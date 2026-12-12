"""History endpoints: paging and filters, the detail, removal, and edits after filing."""

from __future__ import annotations

import csv
import io
import json
from datetime import UTC, datetime, timedelta

import pytest
from httpx import ASGITransport, AsyncClient

from app.database import get_session
from app.main import app
from app.models import AppConfig, DiscJob, DiscTitle, HistoryEdit
from app.models.disc_job import ContentType, JobState, TitleState
from app.services.choice_record import record_auto_choice, record_auto_identity
from tests.unit.conftest import _unit_session_factory


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


async def _config(tmp_path) -> AppConfig:
    async with _unit_session_factory() as session:
        cfg = AppConfig(
            staging_path=str(tmp_path / "staging"),
            library_movies_path=str(tmp_path / "movies"),
            library_tv_path=str(tmp_path / "tv"),
        )
        session.add(cfg)
        await session.commit()
        return cfg


async def _job(**kwargs) -> DiscJob:
    values = dict(
        drive_id="D:",
        volume_label="DISC",
        content_type=ContentType.TV,
        state=JobState.COMPLETED,
        detected_title="Firefly",
        detected_season=1,
    )
    values.update(kwargs)
    async with _unit_session_factory() as session:
        job = DiscJob(**values)
        session.add(job)
        await session.commit()
        await session.refresh(job)
        return job


async def _title(job_id: int, **kwargs) -> DiscTitle:
    values = dict(
        job_id=job_id,
        title_index=0,
        duration_seconds=2600,
        file_size_bytes=1000,
        state=TitleState.COMPLETED,
    )
    values.update(kwargs)
    async with _unit_session_factory() as session:
        title = DiscTitle(**values)
        session.add(title)
        await session.commit()
        await session.refresh(title)
        return title


BASE = datetime(2026, 11, 1, 12, 0, tzinfo=UTC)


# ---------------------------------------------------------------------------
# The list: paging, search, filters
# ---------------------------------------------------------------------------


class TestHistoryList:
    async def test_pages_newest_first_until_a_short_page(self, client):
        for i in range(5):
            await _job(volume_label=f"D{i}", completed_at=BASE + timedelta(days=i))
        first = (await client.get("/api/jobs/history?page=1&per_page=2")).json()
        second = (await client.get("/api/jobs/history?page=2&per_page=2")).json()
        third = (await client.get("/api/jobs/history?page=3&per_page=2")).json()
        assert [j["volume_label"] for j in first] == ["D4", "D3"]
        assert [j["volume_label"] for j in second] == ["D2", "D1"]
        assert [j["volume_label"] for j in third] == ["D0"]
        assert first[0]["outcome"] == "filed"

    async def test_search_and_type(self, client):
        await _job(volume_label="FIREFLY_D1", completed_at=BASE)
        await _job(
            volume_label="BR",
            content_type=ContentType.MOVIE,
            detected_title="Blade Runner",
            tmdb_name="Blade Runner",
            completed_at=BASE,
        )
        hits = (await client.get("/api/jobs/history?q=blade")).json()
        assert [j["volume_label"] for j in hits] == ["BR"]
        assert hits[0]["tmdb_name"] == "Blade Runner"
        tv = (await client.get("/api/jobs/history?content_type=tv")).json()
        assert [j["volume_label"] for j in tv] == ["FIREFLY_D1"]

    async def test_outcome_tells_cancelled_from_failed(self, client):
        await _job(volume_label="OK", completed_at=BASE)
        await _job(volume_label="BROKE", state=JobState.FAILED, error_message="disc unreadable")
        await _job(volume_label="STOP", state=JobState.FAILED, error_message="Cancelled by user")
        await _job(volume_label="QUIET", state=JobState.FAILED, error_message=None)

        def labels(rows):
            return sorted(j["volume_label"] for j in rows)

        failed = (await client.get("/api/jobs/history?outcome=failed")).json()
        cancelled = (await client.get("/api/jobs/history?outcome=cancelled")).json()
        filed = (await client.get("/api/jobs/history?outcome=filed")).json()
        assert labels(failed) == ["BROKE", "QUIET"]
        assert labels(cancelled) == ["STOP"]
        assert cancelled[0]["outcome"] == "cancelled"
        assert labels(filed) == ["OK"]

    async def test_date_range_is_inclusive_days(self, client):
        await _job(volume_label="OCT", completed_at=datetime(2026, 10, 31, 23, 0, tzinfo=UTC))
        await _job(volume_label="NOV1", completed_at=datetime(2026, 11, 1, 0, 30, tzinfo=UTC))
        await _job(volume_label="NOV3", completed_at=datetime(2026, 11, 3, 23, 59, tzinfo=UTC))
        await _job(volume_label="NOV4", completed_at=datetime(2026, 11, 4, 0, 1, tzinfo=UTC))
        rows = (
            await client.get("/api/jobs/history?date_from=2026-11-01&date_to=2026-11-03")
        ).json()
        assert sorted(j["volume_label"] for j in rows) == ["NOV1", "NOV3"]

    async def test_removed_records_are_not_listed_or_counted(self, client):
        await _job(volume_label="KEEP", completed_at=BASE)
        await _job(volume_label="GONE", completed_at=BASE, history_removed_at=BASE)
        rows = (await client.get("/api/jobs/history")).json()
        assert [j["volume_label"] for j in rows] == ["KEEP"]
        stats = (await client.get("/api/jobs/stats")).json()
        assert stats["total_jobs"] == 1


# ---------------------------------------------------------------------------
# Remove
# ---------------------------------------------------------------------------


class TestRemove:
    async def test_remove_one_hides_it_and_keeps_files(self, client, tmp_path):
        library_file = tmp_path / "tv" / "Firefly - S01E01.mkv"
        library_file.parent.mkdir(parents=True)
        library_file.write_text("video")
        job = await _job(completed_at=BASE)
        await _title(job.id, organized_to=str(library_file), matched_episode="S01E01")

        response = await client.delete(f"/api/history/{job.id}")
        assert response.status_code == 200
        assert response.json() == {"removed": [job.id], "refused": []}
        assert (await client.get("/api/jobs/history")).json() == []
        assert library_file.read_text() == "video"
        async with _unit_session_factory() as session:
            row = await session.get(DiscJob, job.id)
            assert row.history_removed_at is not None
            assert row.cleared_at is not None

    async def test_cannot_remove_a_disc_in_progress(self, client):
        job = await _job(state=JobState.REVIEW_NEEDED)
        response = await client.delete(f"/api/history/{job.id}")
        assert response.status_code == 409

    async def test_unknown_disc(self, client):
        assert (await client.delete("/api/history/999")).status_code == 404

    async def test_remove_several(self, client):
        a = await _job(completed_at=BASE)
        b = await _job(state=JobState.FAILED)
        busy = await _job(state=JobState.RIPPING)
        response = await client.post(
            "/api/history/remove", json={"job_ids": [a.id, b.id, busy.id, 999]}
        )
        body = response.json()
        assert body["removed"] == [a.id, b.id]
        assert [r["job_id"] for r in body["refused"]] == [busy.id, 999]


# ---------------------------------------------------------------------------
# Detail
# ---------------------------------------------------------------------------


class TestDetail:
    async def test_tracks_choices_and_earlier_rips(self, client):
        earlier = await _job(volume_label="FIREFLY_D1", created_at=BASE)
        await _title(
            earlier.id,
            source_filename="00800.mpls",
            file_size_bytes=5000,
            organized_to="/tv/Firefly - S01E01.mkv",
            matched_episode="S01E01",
        )
        job = await _job(
            volume_label="FIREFLY_D1",
            created_at=BASE + timedelta(days=3),
            classification_source="manual_correction",
        )
        decided = await _title(
            job.id,
            source_filename="00800.mpls",
            file_size_bytes=5000,
            matched_episode="S01E02",
            match_confidence=1.0,
            match_source="engram",
            organized_to="/tv/Firefly - S01E02.mkv",
            auto_choice_json=json.dumps(
                {"matched_episode": "S01E05", "confidence": 0.41, "source": "engram"}
            ),
        )
        auto = await _title(
            job.id,
            title_index=1,
            matched_episode="S01E03",
            match_confidence=0.93,
            match_source="engram",
        )
        dropped = await _title(
            job.id, title_index=2, state=TitleState.FAILED, matched_episode="skip"
        )

        body = (await client.get(f"/api/history/{job.id}")).json()
        tracks = {t["title_id"]: t for t in body["tracks"]}
        assert tracks[decided.id]["choice"]["engram"]["matched_episode"] == "S01E05"
        assert tracks[decided.id]["choice"]["user"]["matched_episode"] == "S01E02"
        assert tracks[auto.id]["choice"]["engram"]["confidence"] == 0.93
        assert tracks[auto.id]["choice"]["user"] is None
        assert tracks[dropped.id]["outcome"] == "discarded"
        # The identity was corrected before Engram's pick was kept: not recorded.
        assert body["identity"]["engram"] is None
        assert body["identity"]["user"]["title"] == "Firefly"
        assert body["earlier_rips"] == [
            {
                "job_id": earlier.id,
                "created_at": body["earlier_rips"][0]["created_at"],
                "outcome": "filed",
                "title": "Firefly",
                "matching_tracks": 1,
                "filed_tracks": 1,
            }
        ]
        assert tracks[decided.id]["ripped_before"][0]["filed_as"] == "S01E01"
        assert body["editable"] is True

    async def test_failed_disc_is_not_editable(self, client):
        job = await _job(state=JobState.FAILED, error_message="disc unreadable")
        body = (await client.get(f"/api/history/{job.id}")).json()
        assert body["editable"] is False
        assert body["outcome"] == "failed"


class TestChoiceRecording:
    def test_kept_once_and_only_for_engram_picks(self):
        title = DiscTitle(
            job_id=1,
            title_index=0,
            duration_seconds=1,
            matched_episode="S01E05",
            match_confidence=0.4,
            match_source="engram",
        )
        record_auto_choice(title)
        title.matched_episode = "S01E02"
        record_auto_choice(title)  # a second decision must not overwrite Engram's pick
        assert json.loads(title.auto_choice_json)["matched_episode"] == "S01E05"

        by_user = DiscTitle(job_id=1, title_index=1, duration_seconds=1, match_source="user")
        record_auto_choice(by_user)
        assert by_user.auto_choice_json is None

    def test_identity(self):
        job = DiscJob(
            drive_id="D:",
            detected_title="Firefly",
            detected_season=1,
            classification_source="tmdb",
            classification_confidence=0.8,
        )
        record_auto_identity(job)
        assert json.loads(job.auto_identity_json)["season"] == 1
        typed = DiscJob(drive_id="D:", classification_source="manual")
        record_auto_identity(typed)
        assert typed.auto_identity_json is None


# ---------------------------------------------------------------------------
# Edits after filing
# ---------------------------------------------------------------------------


def _video(path, text="video"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


class TestEdits:
    async def _filed_tv(self, tmp_path):
        await _config(tmp_path)
        s1 = tmp_path / "tv" / "Firefly" / "Season 01"
        e3 = _video(s1 / "Firefly - S01E03.mkv", "three")
        job = await _job(completed_at=BASE, classification_source="tmdb", tmdb_id=1437)
        title = await _title(
            job.id,
            title_index=2,
            matched_episode="S01E03",
            match_confidence=0.6,
            match_source="engram",
            organized_to=str(e3),
        )
        return job, title, s1, e3

    async def test_preview_then_apply_a_track_edit(self, client, tmp_path):
        job, title, s1, e3 = await self._filed_tv(tmp_path)
        request = {
            "kind": "track",
            "track": {"title_id": title.id, "kind": "episode", "episode_code": "S01E04"},
        }
        plan = (await client.post(f"/api/history/{job.id}/edit/preview", json=request)).json()
        assert plan["can_apply"] is True
        assert plan["moves"][0]["target"] == str(s1 / "Firefly - S01E04.mkv")
        assert e3.exists(), "preview must not move anything"

        result = (
            await client.post(
                f"/api/history/{job.id}/edit/apply",
                json={"request": request, "token": plan["token"]},
            )
        ).json()
        assert result["status"] == "applied"
        assert (s1 / "Firefly - S01E04.mkv").read_text() == "three"
        assert not e3.exists()

        async with _unit_session_factory() as session:
            row = await session.get(DiscTitle, title.id)
            assert row.matched_episode == "S01E04"
            assert row.organized_to == str(s1 / "Firefly - S01E04.mkv")
            assert row.match_source == "user"
            assert json.loads(row.auto_choice_json)["matched_episode"] == "S01E03"
            edits = (
                await session.execute(
                    HistoryEdit.__table__.select().where(HistoryEdit.job_id == job.id)
                )
            ).all()
            assert len(edits) == 1

        detail = (await client.get(f"/api/history/{job.id}")).json()
        assert detail["edits"][0]["summary"] == "Track 3: S01E03 → S01E04"
        assert detail["edits"][0]["moves"][0]["target"] == str(s1 / "Firefly - S01E04.mkv")
        choice = next(t for t in detail["tracks"] if t["title_id"] == title.id)["choice"]
        assert choice["engram"]["matched_episode"] == "S01E03"
        assert choice["user"]["matched_episode"] == "S01E04"

    async def test_apply_with_a_stale_plan_changes_nothing(self, client, tmp_path):
        job, title, s1, e3 = await self._filed_tv(tmp_path)
        request = {
            "kind": "track",
            "track": {"title_id": title.id, "kind": "episode", "episode_code": "S01E04"},
        }
        plan = (await client.post(f"/api/history/{job.id}/edit/preview", json=request)).json()
        _video(s1 / "Firefly - S01E04.mkv", "arrived meanwhile")
        result = (
            await client.post(
                f"/api/history/{job.id}/edit/apply",
                json={"request": request, "token": plan["token"]},
            )
        ).json()
        assert result["status"] == "plan_changed"
        assert result["plan"]["problems"][0]["code"] == "target_exists"
        assert e3.read_text() == "three"
        assert (s1 / "Firefly - S01E04.mkv").read_text() == "arrived meanwhile"

    async def test_conflict_is_blocked(self, client, tmp_path):
        job, title, s1, e3 = await self._filed_tv(tmp_path)
        _video(s1 / "Firefly - S01E04.mkv", "other")
        request = {
            "kind": "track",
            "track": {"title_id": title.id, "kind": "episode", "episode_code": "S01E04"},
        }
        plan = (await client.post(f"/api/history/{job.id}/edit/preview", json=request)).json()
        result = (
            await client.post(
                f"/api/history/{job.id}/edit/apply",
                json={"request": request, "token": plan["token"]},
            )
        ).json()
        assert result["status"] == "blocked"
        assert e3.exists()

    async def test_record_only_when_the_file_was_renamed_by_hand(self, client, tmp_path):
        job, title, s1, e3 = await self._filed_tv(tmp_path)
        e3.rename(s1 / "my own name.mkv")
        request = {
            "kind": "track",
            "track": {"title_id": title.id, "kind": "episode", "episode_code": "S01E06"},
        }
        plan = (await client.post(f"/api/history/{job.id}/edit/preview", json=request)).json()
        assert plan["record_only_possible"] is True
        assert plan["can_apply"] is False
        refused = (
            await client.post(
                f"/api/history/{job.id}/edit/apply",
                json={"request": request, "token": plan["token"]},
            )
        ).json()
        assert refused["status"] == "blocked"

        result = (
            await client.post(
                f"/api/history/{job.id}/edit/apply",
                json={"request": request, "token": plan["token"], "record_only": True},
            )
        ).json()
        assert result["status"] == "applied"
        assert result["moved"] == []
        async with _unit_session_factory() as session:
            row = await session.get(DiscTitle, title.id)
            assert row.matched_episode == "S01E06"
            # The file is not at the new path, so the record keeps the old one.
            assert row.organized_to == str(e3)
        assert (s1 / "my own name.mkv").exists()

    async def test_identity_edit_moves_the_disc(self, client, tmp_path):
        job, title, s1, e3 = await self._filed_tv(tmp_path)
        request = {
            "kind": "identity",
            "identity": {
                "title": "Firefly",
                "content_type": "tv",
                "tmdb_id": 1437,
                "year": 2002,
                "season": 2,
            },
        }
        plan = (await client.post(f"/api/history/{job.id}/edit/preview", json=request)).json()
        result = (
            await client.post(
                f"/api/history/{job.id}/edit/apply",
                json={"request": request, "token": plan["token"]},
            )
        ).json()
        assert result["status"] == "applied"
        moved = tmp_path / "tv" / "Firefly" / "Season 02" / "Firefly - S02E03.mkv"
        assert moved.read_text() == "three"
        assert str(s1) in result["folders_removed"]
        async with _unit_session_factory() as session:
            row = await session.get(DiscJob, job.id)
            assert row.detected_season == 2
            assert row.classification_source == "manual_correction"
            assert json.loads(row.auto_identity_json)["season"] == 1
            t = await session.get(DiscTitle, title.id)
            assert t.matched_episode == "S02E03"
        detail = (await client.get(f"/api/history/{job.id}")).json()
        assert detail["identity"]["engram"]["season"] == 1
        assert detail["identity"]["user"]["season"] == 2

    async def test_only_filed_discs_can_be_edited(self, client, tmp_path):
        await _config(tmp_path)
        job = await _job(state=JobState.FAILED)
        response = await client.post(
            f"/api/history/{job.id}/edit/preview",
            json={"kind": "identity", "identity": {"title": "X", "content_type": "tv"}},
        )
        assert response.status_code == 409

    async def test_unknown_track_is_404(self, client, tmp_path):
        job, *_ = await self._filed_tv(tmp_path)
        response = await client.post(
            f"/api/history/{job.id}/edit/preview",
            json={"kind": "track", "track": {"title_id": 999, "kind": "extra"}},
        )
        assert response.status_code == 404

    async def test_request_must_carry_its_change(self, client, tmp_path):
        job, *_ = await self._filed_tv(tmp_path)
        response = await client.post(f"/api/history/{job.id}/edit/preview", json={"kind": "track"})
        assert response.status_code == 422


def test_created_at_is_aware():
    # HistoryEdit timestamps are UTC like every other record.
    assert (
        HistoryEdit(
            job_id=1, kind="track", summary="", before_json="{}", after_json="{}"
        ).created_at.tzinfo
        == UTC
    )


# ---------------------------------------------------------------------------
# The CSV export
# ---------------------------------------------------------------------------


def _csv(response) -> list[dict]:
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers["content-disposition"]
    text = response.content.decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(text)))


@pytest.mark.asyncio
class TestExport:
    async def test_one_row_per_track_newest_disc_first(self, client):
        old = await _job(
            detected_title="Firefly", volume_label="FIREFLY_D1", completed_at=BASE, tmdb_year=2002
        )
        await _title(
            old.id,
            title_index=1,
            matched_episode="S01E02",
            match_confidence=0.91,
            match_source="engram",
            organized_to="/library/tv/Firefly/S01E02.mkv",
            duration_seconds=2640,
            file_size_bytes=2_500_000_000,
        )
        await _title(old.id, title_index=0, is_extra=True, organized_to="/library/tv/Firefly/x.mkv")
        new = await _job(
            detected_title="Blade Runner",
            content_type=ContentType.MOVIE,
            detected_season=None,
            completed_at=BASE + timedelta(days=1),
        )
        await _title(new.id, title_index=0, edition="Final Cut", match_source="user")

        rows = _csv(await client.get("/api/history/export.csv"))

        assert [(r["Title"], r["Track"]) for r in rows] == [
            ("Blade Runner", "1"),
            ("Firefly", "1"),
            ("Firefly", "2"),
        ]
        movie, extra, episode = rows
        assert movie["Type"] == "Movie" and movie["Edition"] == "Final Cut"
        assert movie["Chosen by"] == "You" and movie["Engram's pick"] == ""
        assert extra["Track outcome"] == "In library as an extra" and extra["Episode"] == ""
        assert episode == {
            "Finished": "2026-11-01 12:00",
            "Title": "Firefly",
            "Year": "2002",
            "Type": "TV",
            "Season": "1",
            "Disc label": "FIREFLY_D1",
            "Disc outcome": "In library",
            "Track": "2",
            "Minutes": "44",
            "Size (GB)": "2.50",
            "Track outcome": "In library",
            "Episode": "S01E02",
            "Edition": "",
            "Chosen by": "Engram",
            "Engram's pick": "S01E02",
            "Engram's confidence": "91%",
            "File": "/library/tv/Firefly/S01E02.mkv",
        }

    async def test_takes_the_lists_filters_and_leaves_removed_discs_out(self, client):
        await _job(detected_title="Firefly", completed_at=BASE)
        await _job(detected_title="Blade Runner", content_type=ContentType.MOVIE, completed_at=BASE)
        gone = await _job(detected_title="Blade Runner 2049", completed_at=BASE)
        await client.delete(f"/api/history/{gone.id}")

        rows = _csv(await client.get("/api/history/export.csv?q=blade"))

        assert [r["Title"] for r in rows] == ["Blade Runner"]
        assert rows[0]["Track"] == ""

    async def test_a_title_that_looks_like_a_formula_is_not_run(self, client):
        await _job(detected_title="=HYPERLINK(1)", completed_at=BASE)
        rows = _csv(await client.get("/api/history/export.csv"))
        assert rows[0]["Title"] == "'=HYPERLINK(1)"


# ---------------------------------------------------------------------------
# Library drift
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestDrift:
    async def test_lists_filed_tracks_whose_file_is_gone(self, client, tmp_path):
        there = tmp_path / "Firefly - S01E01.mkv"
        there.write_text("video")
        gone = tmp_path / "Firefly - S01E02.mkv"
        job = await _job(detected_title="Firefly", completed_at=BASE)
        await _title(job.id, title_index=0, matched_episode="S01E01", organized_to=str(there))
        missing = await _title(
            job.id, title_index=1, matched_episode="S01E02", organized_to=str(gone)
        )
        # Not filed, a failed disc, and a disc removed from History: none of these count.
        await _title(job.id, title_index=2, state=TitleState.FAILED, organized_to=str(gone))
        failed = await _job(state=JobState.FAILED, completed_at=BASE)
        await _title(failed.id, organized_to=str(gone))
        removed = await _job(completed_at=BASE)
        await _title(removed.id, organized_to=str(gone))
        await client.delete(f"/api/history/{removed.id}")

        body = (await client.get("/api/history/drift")).json()

        assert body["checked"] == 2 and body["truncated"] is False
        assert body["missing"] == [
            {
                "job_id": job.id,
                "title_id": missing.id,
                "title_index": 1,
                "disc_title": "Firefly",
                "matched_episode": "S01E02",
                "is_extra": False,
                "organized_to": str(gone),
                "completed_at": body["missing"][0]["completed_at"],
            }
        ]

    async def test_the_detail_marks_the_track(self, client, tmp_path):
        there = tmp_path / "a.mkv"
        there.write_text("video")
        job = await _job(completed_at=BASE)
        await _title(job.id, title_index=0, organized_to=str(there))
        await _title(job.id, title_index=1, organized_to=str(tmp_path / "b.mkv"))

        tracks = (await client.get(f"/api/history/{job.id}")).json()["tracks"]

        assert [t["file_missing"] for t in sorted(tracks, key=lambda t: t["title_index"])] == [
            False,
            True,
        ]


# ---------------------------------------------------------------------------
# Spot checks
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestSpotChecks:
    async def test_lists_weak_matches_nobody_looked_at(self, client):
        job = await _job(detected_title="Firefly", completed_at=BASE)
        weak = await _title(
            job.id,
            title_index=0,
            matched_episode="S01E04",
            match_confidence=0.52,
            match_source="engram",
            organized_to="/tv/Firefly/S01E04.mkv",
        )
        # A strong match, one a person chose, one a person changed, an extra, and no match at all.
        await _title(job.id, title_index=1, matched_episode="S01E01", match_confidence=0.95)
        await _title(
            job.id,
            title_index=2,
            matched_episode="S01E02",
            match_confidence=0.4,
            match_source="user",
        )
        changed = await _title(
            job.id, title_index=3, matched_episode="S01E03", match_confidence=0.4
        )
        async with _unit_session_factory() as session:
            title = await session.get(DiscTitle, changed.id)
            record_auto_choice(title)
            await session.commit()
        await _title(
            job.id, title_index=4, matched_episode="S01E05", match_confidence=0.3, is_extra=True
        )
        await _title(job.id, title_index=5, match_confidence=0.0)
        # A weak match on a failed disc is not a filed episode.
        failed = await _job(state=JobState.FAILED, completed_at=BASE)
        await _title(failed.id, matched_episode="S01E09", match_confidence=0.3)

        body = (await client.get("/api/history/spot-checks")).json()

        assert body["below"] == 0.75
        assert [(t["title_id"], t["matched_episode"]) for t in body["tracks"]] == [
            (weak.id, "S01E04")
        ]
        assert body["tracks"][0]["disc_title"] == "Firefly"
        assert body["tracks"][0]["match_confidence"] == 0.52
