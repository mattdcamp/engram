"""Quick approve from the review alert: the one-tap rule, the endpoints and the alert.

No network and no subprocesses: the job manager's apply calls are patched, and
the destination preview runs against empty library folders under tmp_path
(or is patched to say what is already in the library).
"""

import json
from unittest.mock import AsyncMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from app.api.push_routes import QUICK_OFF
from app.core import web_push
from app.core.quick_approve import decide, destinations_to_check
from app.core.review_plan import build_review_plan
from app.core.web_push import Delivery
from app.main import app
from app.models.app_config import AppConfig
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
from app.services import push_service, quick_approve_service
from tests.unit.conftest import _unit_session_factory

FCM = "https://fcm.googleapis.com/fcm/send/abc123SECRETTOKEN"


# --------------------------------------------------------------------------
# Building jobs, in memory and in the unit DB
# --------------------------------------------------------------------------


def _job(**fields) -> DiscJob:
    values = {
        "id": 7,
        "drive_id": "E:",
        "volume_label": "SHOW_S1_D1",
        "content_type": ContentType.TV,
        "state": JobState.REVIEW_NEEDED,
        "detected_title": "The Show",
        "detected_season": 1,
        "disc_number": 1,
        "tmdb_id": 1234,
    }
    values.update(fields)
    return DiscJob(**values)


def _episode(title_id: int, code: str, *, confidence: float = 0.95, **fields) -> DiscTitle:
    values = {
        "id": title_id,
        "job_id": 7,
        "title_index": title_id - 1,
        "duration_seconds": 2600,
        "state": TitleState.MATCHED,
        "matched_episode": code,
        "match_confidence": confidence,
        "output_filename": f"/staging/t{title_id}.mkv",
    }
    values.update(fields)
    return DiscTitle(**values)


def _feature(title_id: int, **fields) -> DiscTitle:
    values = {
        "id": title_id,
        "job_id": 7,
        "title_index": title_id - 1,
        "duration_seconds": 7200,
        "state": TitleState.REVIEW,
        "output_filename": f"/staging/t{title_id}.mkv",
    }
    values.update(fields)
    return DiscTitle(**values)


def _movie_job(**fields) -> DiscJob:
    return _job(
        content_type=ContentType.MOVIE,
        detected_title="The Film",
        detected_season=None,
        disc_number=None,
        volume_label="THE_FILM",
        **fields,
    )


def _decide(job, titles, in_library=None, problems=None):
    plan = build_review_plan(job, titles, tmdb_configured=True)
    return decide(plan, job, in_library or {}, problems or {})


# --------------------------------------------------------------------------
# The rule
# --------------------------------------------------------------------------


class TestDecide:
    def test_a_confidently_matched_tv_disc_is_ready(self):
        result = _decide(_job(), [_episode(1, "S01E01"), _episode(2, "S01E02")])
        assert result.ready, result.reason
        assert result.kind == "tv"
        assert [i.label for i in result.adding] == ["S01E01", "S01E02"]
        assert result.skipping == []
        # Nothing awaiting review: approving confirms every matched track.
        assert result.decisions == [
            {"title_id": 1, "episode_code": "S01E01"},
            {"title_id": 2, "episode_code": "S01E02"},
        ]
        assert result.digest

    def test_an_episode_already_in_the_library_is_skipped_never_replaced(self):
        titles = [_episode(1, "S01E01"), _episode(2, "S01E02")]
        result = _decide(_job(), titles, in_library={1: True, 2: False})
        assert result.ready, result.reason
        assert [i.label for i in result.adding] == ["S01E02"]
        assert [(i.label, i.why) for i in result.skipping] == [("S01E01", "Already in the library")]
        assert {"title_id": 1, "episode_code": "S01E01", "conflict_resolution": "skip"} in (
            result.decisions
        )
        assert not any(
            d.get("conflict_resolution") in ("overwrite", "rename") for d in result.decisions
        )

    def test_a_track_the_server_bounced_on_a_library_copy_is_skipped(self):
        bounced = _episode(
            2,
            "S01E02",
            state=TitleState.REVIEW,
            match_details=json.dumps({"error": "file_exists", "existing_path": "/tv/x.mkv"}),
        )
        result = _decide(_job(), [_episode(1, "S01E01"), bounced])
        assert result.ready, result.reason
        assert [i.label for i in result.skipping] == ["S01E02"]
        assert {"title_id": 2, "episode_code": "S01E02", "conflict_resolution": "skip"} in (
            result.decisions
        )

    def test_everything_already_there_is_refused(self):
        result = _decide(_job(), [_episode(1, "S01E01")], in_library={1: True})
        assert not result.ready
        assert "Nothing new to add" in result.reason

    def test_a_low_confidence_match_is_refused(self):
        guess = _episode(2, "S01E02", confidence=0.4, state=TitleState.REVIEW)
        result = _decide(_job(), [_episode(1, "S01E01"), guess])
        assert not result.ready
        assert "need" in result.reason
        assert result.decisions == []

    def test_an_unmatched_track_is_refused(self):
        unmatched = _episode(2, None, state=TitleState.REVIEW)
        result = _decide(_job(), [_episode(1, "S01E01"), unmatched])
        assert not result.ready

    def test_two_tracks_on_one_episode_are_refused(self):
        result = _decide(_job(), [_episode(1, "S01E01"), _episode(2, "S01E01")])
        assert not result.ready
        assert "same episode" in result.reason

    def test_a_runtime_warning_is_refused(self):
        result = _decide(_job(runtime_warning="Runs 40 min short"), [_episode(1, "S01E01")])
        assert not result.ready
        assert result.reason == "Runs 40 min short"

    def test_an_unknown_season_is_refused(self):
        result = _decide(_job(detected_season=None), [_episode(1, "S01E01")])
        assert not result.ready

    def test_a_failed_rip_is_refused(self):
        failed = _episode(
            2, None, state=TitleState.REVIEW, match_details=json.dumps({"error": "rip_stalled"})
        )
        result = _decide(_job(), [_episode(1, "S01E01"), failed])
        assert not result.ready

    def test_an_unconfirmed_identity_is_refused(self):
        result = _decide(_job(tmdb_id=None), [_episode(1, "S01E01")])
        assert not result.ready
        assert "Confirm" in result.reason

    def test_a_path_engram_cannot_work_out_is_refused(self):
        result = _decide(_job(), [_episode(1, "S01E01")], problems={1: "No TV library folder."})
        assert not result.ready
        assert "No TV library folder." in result.reason

    def test_a_disc_no_longer_in_review_is_refused(self):
        result = _decide(_job(state=JobState.COMPLETED), [_episode(1, "S01E01")])
        assert not result.ready

    def test_a_movie_with_one_feature_is_ready(self):
        result = _decide(_movie_job(), [_feature(1)])
        assert result.ready, result.reason
        assert result.kind == "movie"
        assert result.movie_title_id == 1
        assert [i.label for i in result.adding] == ["The film"]

    def test_a_movie_already_in_the_library_is_refused(self):
        result = _decide(_movie_job(), [_feature(1)], in_library={1: True})
        assert not result.ready
        assert "already in the library" in result.reason

    def test_a_movie_with_two_possible_cuts_is_refused(self):
        result = _decide(_movie_job(), [_feature(1), _feature(2, duration_seconds=7900)])
        assert not result.ready

    def test_a_box_set_film_named_by_length_is_refused(self):
        job = _movie_job(box_set_json=json.dumps({"set_name": "Trilogy", "picked_by": "runtime"}))
        result = _decide(job, [_feature(1)])
        assert not result.ready
        assert "length" in result.reason

    def test_the_digest_follows_what_is_sent(self):
        titles = [_episode(1, "S01E01"), _episode(2, "S01E02")]
        plain = _decide(_job(), titles).digest
        assert _decide(_job(), titles).digest == plain
        assert _decide(_job(), titles, in_library={1: True}).digest != plain

    def test_destinations_asked_for_are_what_the_tap_would_add(self):
        job = _job()
        plan = build_review_plan(job, [_episode(1, "S01E01"), _episode(2, "S01E02")])
        assert destinations_to_check(plan) == [(1, "S01E01"), (2, "S01E02")]
        movie = _movie_job()
        assert destinations_to_check(build_review_plan(movie, [_feature(1)])) == [(1, None)]


# --------------------------------------------------------------------------
# The endpoints
# --------------------------------------------------------------------------


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


async def _seed_config(tmp_path, **fields) -> None:
    for name in ("staging", "movies", "tv", "cache"):
        (tmp_path / name).mkdir(exist_ok=True)
    async with _unit_session_factory() as session:
        session.add(
            AppConfig(
                staging_path=str(tmp_path / "staging"),
                library_movies_path=str(tmp_path / "movies"),
                library_tv_path=str(tmp_path / "tv"),
                subtitles_cache_path=str(tmp_path / "cache"),
                **fields,
            )
        )
        await session.commit()


async def _seed(job: DiscJob, titles: list[DiscTitle]) -> int:
    async with _unit_session_factory() as session:
        job.id = None
        session.add(job)
        await session.commit()
        await session.refresh(job)
        for title in titles:
            title.id = None
            title.job_id = job.id
            session.add(title)
        await session.commit()
        return job.id


def _tv_disc() -> tuple[DiscJob, list[DiscTitle]]:
    return _job(), [_episode(1, "S01E01"), _episode(2, "S01E02")]


@pytest.fixture
def apply():
    from app.services.job_manager import job_manager

    with (
        patch.object(job_manager, "apply_review_batch", new=AsyncMock()) as batch,
        patch.object(job_manager, "apply_review", new=AsyncMock()) as single,
    ):
        yield batch, single


class TestEndpoints:
    async def test_off_by_default(self, client, tmp_path, apply):
        await _seed_config(tmp_path)
        job_id = await _seed(*_tv_disc())
        body = (await client.get(f"/api/jobs/{job_id}/quick-approve")).json()
        assert body["enabled"] is False
        assert body["ready"] is False
        assert body["reason"] == QUICK_OFF
        resp = await client.post(f"/api/jobs/{job_id}/quick-approve", json={})
        assert resp.status_code == 409
        assert resp.json()["detail"] == QUICK_OFF
        apply[0].assert_not_awaited()

    async def test_the_setting_is_in_the_config(self, client, tmp_path):
        await _seed_config(tmp_path)
        assert (await client.get("/api/config")).json()["push_quick_approve"] is False
        resp = await client.put("/api/config", json={"push_quick_approve": True})
        assert resp.status_code == 200
        assert (await client.get("/api/config")).json()["push_quick_approve"] is True

    async def test_a_ready_disc_is_shown_and_added(self, client, tmp_path, apply):
        await _seed_config(tmp_path, push_quick_approve=True)
        job_id = await _seed(*_tv_disc())
        shown = (await client.get(f"/api/jobs/{job_id}/quick-approve")).json()
        assert shown["ready"] is True, shown["reason"]
        assert shown["name"] == "The Show S1 disc 1"
        assert [i["label"] for i in shown["adding"]] == ["S01E01", "S01E02"]
        resp = await client.post(
            f"/api/jobs/{job_id}/quick-approve", json={"expect": shown["digest"]}
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["added"] == 2
        assert resp.json()["message"] == "Added 2 tracks to the library."
        batch, single = apply
        batch.assert_awaited_once()
        assert batch.await_args.args[0] == job_id
        sent = batch.await_args.args[1]
        assert [d["episode_code"] for d in sent] == ["S01E01", "S01E02"]
        single.assert_not_awaited()

    async def test_no_body_works_like_the_alert_action(self, client, tmp_path, apply):
        await _seed_config(tmp_path, push_quick_approve=True)
        job_id = await _seed(*_tv_disc())
        resp = await client.post(f"/api/jobs/{job_id}/quick-approve")
        assert resp.status_code == 200, resp.text
        apply[0].assert_awaited_once()

    async def test_an_episode_in_the_library_is_sent_as_skip(self, client, tmp_path, apply):
        await _seed_config(tmp_path, push_quick_approve=True)
        job_id = await _seed(*_tv_disc())
        async with _unit_session_factory() as session:
            from sqlmodel import select

            first = (
                (await session.execute(select(DiscTitle).where(DiscTitle.job_id == job_id)))
                .scalars()
                .all()
            )[0].id

        async def found(job, titles, pairs):
            return {first: True}, {}

        with patch.object(quick_approve_service, "_destinations", new=found):
            shown = (await client.get(f"/api/jobs/{job_id}/quick-approve")).json()
            assert [i["why"] for i in shown["skipping"]] == ["Already in the library"]
            resp = await client.post(f"/api/jobs/{job_id}/quick-approve", json={})
        assert resp.status_code == 200, resp.text
        assert resp.json()["message"] == "Added 1 track to the library, skipped 1."
        sent = apply[0].await_args.args[1]
        assert {"title_id": first, "episode_code": "S01E01", "conflict_resolution": "skip"} in sent

    async def test_a_disc_that_changed_since_it_was_shown_is_not_added(
        self, client, tmp_path, apply
    ):
        await _seed_config(tmp_path, push_quick_approve=True)
        job_id = await _seed(*_tv_disc())
        resp = await client.post(f"/api/jobs/{job_id}/quick-approve", json={"expect": "0" * 16})
        assert resp.status_code == 409
        assert "changed" in resp.json()["detail"]
        apply[0].assert_not_awaited()

    async def test_a_disc_that_needs_a_look_is_refused(self, client, tmp_path, apply):
        await _seed_config(tmp_path, push_quick_approve=True)
        titles = [_episode(1, "S01E01"), _episode(2, "S01E02", confidence=0.4, state="review")]
        job_id = await _seed(_job(), titles)
        shown = (await client.get(f"/api/jobs/{job_id}/quick-approve")).json()
        assert shown["ready"] is False
        assert shown["reason"]
        resp = await client.post(f"/api/jobs/{job_id}/quick-approve", json={})
        assert resp.status_code == 409
        assert resp.json()["detail"] == shown["reason"]
        apply[0].assert_not_awaited()
        apply[1].assert_not_awaited()

    async def test_a_movie_is_added_keeping_any_library_copy(self, client, tmp_path, apply):
        await _seed_config(
            tmp_path, push_quick_approve=True, conflict_resolution_default="overwrite"
        )
        job_id = await _seed(_movie_job(), [_feature(1)])
        resp = await client.post(f"/api/jobs/{job_id}/quick-approve", json={})
        assert resp.status_code == 200, resp.text
        single = apply[1]
        single.assert_awaited_once()
        assert single.await_args.kwargs["conflict_resolution"] == "skip"

    async def test_an_unknown_job_is_404(self, client, tmp_path, apply):
        await _seed_config(tmp_path, push_quick_approve=True)
        assert (await client.get("/api/jobs/999/quick-approve")).status_code == 404
        assert (await client.post("/api/jobs/999/quick-approve", json={})).status_code == 404

    async def test_a_cross_site_post_is_refused(self, client, tmp_path, apply):
        await _seed_config(tmp_path, push_quick_approve=True)
        job_id = await _seed(*_tv_disc())
        resp = await client.post(
            f"/api/jobs/{job_id}/quick-approve",
            json={},
            headers={"sec-fetch-site": "cross-site", "origin": "https://evil.example.com"},
        )
        assert resp.status_code == 403
        apply[0].assert_not_awaited()


# --------------------------------------------------------------------------
# The alert
# --------------------------------------------------------------------------


async def _alerts_on(tmp_path, **config) -> None:
    from tests.unit.test_push_alerts import AUTH, IPHONE_UA, P256DH

    await _seed_config(tmp_path, push_enabled=True, **config)
    await push_service.ensure_keys()
    await push_service.save_device(FCM, P256DH, AUTH, IPHONE_UA)


class TestAlert:
    async def test_with_the_setting_off_the_alert_is_unchanged(self, tmp_path):
        await _alerts_on(tmp_path)
        job_id = await _seed(*_tv_disc())
        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "review")
        alert = spy.await_args.args[3]
        assert alert.url == f"/review/{job_id}"
        assert "approve" not in json.loads(alert.payload())

    async def test_a_ready_disc_opens_the_quick_screen_and_offers_the_action(self, tmp_path):
        await _alerts_on(tmp_path, push_quick_approve=True)
        job_id = await _seed(*_tv_disc())
        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "review")
        alert = spy.await_args.args[3]
        assert alert.url == f"/review/{job_id}/quick"
        assert alert.body == "2 tracks ready to add. Tap to check."
        payload = json.loads(alert.payload())
        assert payload["approve"] == job_id
        # Only the job id: no token or secret travels in the alert.
        assert set(payload) == {"title", "body", "url", "tag", "approve"}

    async def test_a_disc_that_needs_a_look_gets_the_usual_alert(self, tmp_path):
        await _alerts_on(tmp_path, push_quick_approve=True)
        titles = [_episode(1, "S01E01"), _episode(2, "S01E02", confidence=0.4, state="review")]
        job_id = await _seed(_job(), titles)
        with patch.object(web_push, "send", new=AsyncMock(return_value=Delivery(True, 201))) as spy:
            await push_service.send_job_event(job_id, "review")
        alert = spy.await_args.args[3]
        assert alert.url == f"/review/{job_id}"
        assert alert.approve_job is None
