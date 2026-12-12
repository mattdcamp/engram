"""The v2 review plan: groups, per-track reasons, blockers and the primary action."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.review_plan import build_review_plan
from tests.fixtures.review_plan_discs import (
    FEATURE_SECONDS,
    LIBRARY_EPISODE,
    LIBRARY_MOVIE,
    THEATRICAL_SECONDS,
    blade_runner_48,
    bonus_disc,
    file_exists_details,
    job,
    movie_library_conflict,
    movie_with_held_extras,
    rip_failure_details,
    title,
)


def by_index(plan):
    return {t.title_index: t for t in plan.tracks}


def group(plan, key):
    return next(g for g in plan.groups if g.key == key)


def indices(plan, key):
    tracks = {t.title_id: t.title_index for t in plan.tracks}
    return [tracks[i] for i in group(plan, key).title_ids]


# --- the 48-track movie disc ---------------------------------------------------


def test_blade_runner_48_groups_the_four_real_titles_apart_from_44_others():
    disc, titles = blade_runner_48()
    plan = build_review_plan(disc, titles, extras_policy="skip")

    assert len(plan.tracks) == 48
    assert [g.key for g in plan.groups] == [
        "features",
        "alternates",
        "extras",
        "not_ripped",
        "failed",
        "done",
    ]
    assert indices(plan, "features") == [0, 3]
    assert indices(plan, "alternates") == [1, 2]
    assert len(group(plan, "extras").title_ids) == 43
    assert indices(plan, "not_ripped") == [4]
    assert indices(plan, "failed") == []
    assert indices(plan, "done") == []


def test_blade_runner_48_says_why_for_every_track():
    disc, titles = blade_runner_48()
    tracks = by_index(build_review_plan(disc, titles, extras_policy="skip"))

    assert tracks[0].suggested_action == "feature"
    assert tracks[0].reason.code == "likely_original"
    assert tracks[3].suggested_action == "discard"
    assert tracks[3].reason.code == "feature_candidate"
    assert tracks[3].reason.text == "Another feature-length cut, −5 min from #0"
    assert tracks[3].reason.evidence == {"minutes": 113, "delta_minutes": -5}
    for alt in (1, 2):
        assert tracks[alt].reason.code == "alternate_version"
        assert tracks[alt].reason.evidence == {"of_index": 0}
        assert tracks[alt].suggested_action == "discard"
    assert tracks[4].reason.code == "duplicate"
    assert tracks[4].reason.evidence == {"of_index": 0}
    assert tracks[4].reason.text == "Same video as title 0 (00800.mpls)"
    assert {tracks[i].reason.code for i in range(5, 45)} == {"too_short"}
    assert {tracks[i].reason.code for i in range(45, 48)} == {"not_feature"}
    assert tracks[45].reason.evidence["policy"] == "skip"
    assert all(t.reason.text for t in tracks.values())


def test_blade_runner_48_collapses_skipped_extras_with_a_summary():
    disc, titles = blade_runner_48()
    plan = build_review_plan(disc, titles, extras_policy="skip")

    extras = group(plan, "extras")
    assert extras.collapsed is True
    assert extras.summary == "43 tracks · 0:30 to 14:10"
    assert group(plan, "features").collapsed is False
    assert group(plan, "features").summary == "2 tracks · 1:53:12 to 1:57:36"


def test_blade_runner_48_primary_action_files_the_original():
    disc, titles = blade_runner_48()
    plan = build_review_plan(disc, titles, extras_policy="skip")

    assert plan.blockers == []
    action = plan.primary_action
    assert action.code == "file_movie"
    # Select deletes every other rip still in staging: the three other cuts and
    # the three extras the skip policy left there. Settled tracks hold no rip.
    assert action.label == "Add #0 to the library as the movie, delete 6 other rips"
    assert (action.keeps_extras, action.deletes_rips) == (0, 6)
    assert action.enabled is True
    assert action.title_id == 100
    assert action.requires_confirmation is False


def test_extras_are_expanded_when_the_policy_keeps_them():
    disc, titles = blade_runner_48()
    assert group(build_review_plan(disc, titles, extras_policy="keep"), "extras").collapsed is False


def test_a_runtime_warning_asks_for_confirmation_but_does_not_block():
    disc, titles = blade_runner_48()
    disc.runtime_warning = "Feature is 118 min; Blade Runner 2049 runs 164 min on TMDB."
    plan = build_review_plan(disc, titles, extras_policy="skip")

    assert [b.code for b in plan.blockers] == ["runtime_mismatch"]
    assert plan.blockers[0].text == disc.runtime_warning
    assert plan.primary_action.enabled is True
    assert plan.primary_action.requires_confirmation is True


# --- movie features ------------------------------------------------------------


def test_the_only_feature_length_track_is_the_feature():
    plan = build_review_plan(job(), [title(0, duration_seconds=6000)])
    (track,) = plan.tracks
    assert (track.suggested_action, track.reason.code) == ("feature", "longest")
    assert plan.primary_action.label == "Add #0 to the library as the movie"


def test_without_alternates_the_longest_cut_is_suggested():
    plan = build_review_plan(
        job(), [title(0, duration_seconds=6000), title(1, duration_seconds=6600)]
    )
    tracks = by_index(plan)
    assert tracks[1].suggested_action == "feature"
    assert tracks[0].reason.text == "Another feature-length cut, −10 min from #1"


def test_the_pipelines_single_selection_wins():
    plan = build_review_plan(
        job(),
        [
            title(0, duration_seconds=6000, is_selected=True),
            title(1, duration_seconds=6600, is_selected=False),
        ],
    )
    tracks = by_index(plan)
    assert (tracks[0].suggested_action, tracks[0].reason.code) == ("feature", "selected")


def test_a_movie_extra_awaiting_a_choice_is_a_held_extra():
    """extras_policy "ask" holds each extra in REVIEW for keep or discard."""
    plan = build_review_plan(
        job(),
        [
            title(0, duration_seconds=6000),
            title(
                1,
                duration_seconds=900,
                is_extra=True,
                details={
                    "auto_sorted": "extras",
                    "action": "review",
                    "reason": "Not the main feature",
                },
            ),
        ],
        extras_policy="ask",
    )
    extra = by_index(plan)[1]
    assert (extra.group, extra.suggested_action, extra.reason.code) == (
        "extras",
        "extra",
        "held_extra",
    )
    assert extra.reason.text == "Extra, kept unless you discard it"
    assert group(plan, "extras").collapsed is False
    assert plan.primary_action.label == "Add #0 to the library as the movie, keep 1 extra"


def test_a_movie_still_ripping_cannot_be_filed_yet():
    plan = build_review_plan(
        job(), [title(0, duration_seconds=6000), title(1, duration_seconds=6600, state="ripping")]
    )
    assert [b.code for b in plan.blockers] == ["in_progress"]
    assert plan.primary_action.enabled is False


# --- TV episodes ---------------------------------------------------------------


def tv_job(**overrides):
    fields = {"content_type": "tv", "detected_title": "Firefly", "detected_season": 1}
    return job(**{**fields, **overrides})


def episode(index, code, confidence, state="review", **overrides):
    return title(
        index,
        matched_episode=code,
        match_confidence=confidence,
        state=state,
        match_source="engram",
        **overrides,
    )


def test_tv_matches_are_kept_guesses_and_misses_need_an_episode():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E01", 0.95, state="matched"),
            episode(1, "S01E02", 0.6),
            episode(2, None, 0.0),
        ],
    )
    tracks = by_index(plan)
    assert (tracks[0].reason.code, tracks[0].suggested_action) == ("matched", "keep")
    assert tracks[0].reason.text == "Matched S01E01 (95%)"
    assert tracks[0].reason.evidence == {"episode": "S01E01", "confidence": 95, "source": "engram"}
    assert (tracks[1].reason.code, tracks[1].suggested_action) == ("low_confidence", "assign")
    assert tracks[1].reason.text == "Best guess S01E02 at 60%"
    assert (tracks[2].reason.code, tracks[2].suggested_action) == ("unmatched", "assign")
    assert [b.code for b in plan.blockers] == ["needs_choice"]
    assert plan.blockers[0].count == 2
    assert plan.primary_action.code == "choose"
    assert plan.primary_action.label == "Choose 2 more"
    assert plan.primary_action.enabled is False


def test_two_tracks_claiming_one_episode_are_flagged_on_both():
    plan = build_review_plan(
        tv_job(), [episode(0, "S01E03", 0.9), episode(1, "s01e03", 0.8), episode(2, "S01E04", 0.9)]
    )
    tracks = by_index(plan)
    assert tracks[0].reason.code == tracks[1].reason.code == "episode_conflict"
    assert tracks[0].reason.text == "S01E03 is also claimed by #1"
    assert tracks[1].reason.evidence["also_indices"] == [0]
    assert tracks[2].reason.code == "matched"
    assert [b.code for b in plan.blockers] == ["episode_conflict"]
    assert plan.primary_action.code == "fix_conflicts"


def test_a_clean_tv_disc_files_its_episodes_and_kept_extras():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E01", 0.95, state="matched"),
            episode(1, "S01E02", 0.9),
            title(
                2,
                duration_seconds=300,
                state="matched",
                matched_episode="extra",
                match_confidence=1.0,
                is_extra=True,
                details={
                    "auto_sorted": "extras",
                    "action": "deferred",
                    "reason": "Duration 5min doesn't match episode runtimes",
                },
            ),
        ],
        extras_policy="keep",
    )
    extra = by_index(plan)[2]
    assert (extra.group, extra.reason.code, extra.suggested_action) == (
        "extras",
        "extra_runtime",
        "extra",
    )
    assert extra.reason.text == "Duration 5min doesn't match episode runtimes"
    assert plan.blockers == []
    assert plan.primary_action.code == "file_episodes"
    assert plan.primary_action.label == "Add 2 episodes and 1 extra to the library"
    assert plan.primary_action.enabled is True


def test_a_tv_extra_the_skip_policy_dropped_is_in_the_collapsed_extras():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E01", 0.95, state="matched"),
            title(
                1,
                duration_seconds=240,
                state="completed",
                is_extra=True,
                details={
                    "auto_sorted": "extras",
                    "action": "skipped",
                    "reason": "Duration 4min doesn't match episode runtimes",
                },
            ),
        ],
        extras_policy="skip",
    )
    extra = by_index(plan)[1]
    assert (extra.group, extra.reason.code, extra.suggested_action) == (
        "extras",
        "extra_runtime",
        "none",
    )
    assert group(plan, "extras").collapsed is True
    assert group(plan, "episodes").label == "Episodes"


# --- settled tracks --------------------------------------------------------------


def test_settled_tracks_say_what_became_of_them():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E01", 0.95, state="matched"),
            title(
                1,
                state="skipped",
                details={"reason": "Stopped by user", "skipped": True, "stopped": True},
            ),
            title(2, state="skipped", is_selected=False),
            title(3, state="completed", details={"reason": "Play All concatenation title"}),
            title(4, state="failed", matched_episode="skip"),
            title(5, state="failed", details={"message": "MakeMKV wrote no file"}),
            title(
                6,
                state="completed",
                matched_episode="S01E06",
                organized_to="/tv/Firefly/Season 01/Firefly - S01E06.mkv",
            ),
            title(
                7,
                state="skipped",
                details={
                    "reason": "Alternate version of title 0 (00800.mpls), likely localized",
                    "skipped": True,
                    "auto_skipped": True,
                    "alternate_of": 0,
                },
            ),
        ],
    )
    tracks = by_index(plan)
    expected = {
        1: ("not_ripped", "stopped"),
        2: ("not_ripped", "user_skipped"),
        3: ("not_ripped", "play_all"),
        4: ("done", "discarded"),
        5: ("failed", "failed"),
        6: ("done", "filed"),
        7: ("not_ripped", "alternate_version"),
    }
    assert {i: (tracks[i].group, tracks[i].reason.code) for i in expected} == expected
    assert tracks[5].reason.text == "MakeMKV wrote no file"
    assert tracks[6].reason.text == "Added as S01E06"
    assert tracks[6].reason.evidence == {
        "organized_to": "/tv/Firefly/Season 01/Firefly - S01E06.mkv"
    }
    assert {tracks[i].suggested_action for i in expected} == {"none"}
    assert group(plan, "not_ripped").collapsed is True
    assert group(plan, "done").collapsed is True
    assert group(plan, "failed").collapsed is False


# --- job level -------------------------------------------------------------------


def test_a_disc_held_before_the_rip_offers_start_rip():
    plan = build_review_plan(
        tv_job(review_reason="Holding before the rip: choose the tracks, then Start rip."),
        [title(0, state="pending"), title(1, state="pending"), title(2, state="skipped")],
    )
    assert by_index(plan)[0].reason.code == "waiting_to_rip"
    assert by_index(plan)[0].reason.text == "Waiting for Start rip"
    assert plan.primary_action.code == "start_rip"
    assert plan.primary_action.label == "Start rip (2 tracks)"


def test_an_unconfirmed_identity_comes_first():
    plan = build_review_plan(tv_job(tmdb_id=None), [episode(0, "S01E01", 0.95, state="matched")])
    assert plan.blockers[0].code == "identity_unresolved"
    assert plan.primary_action.code == "identify"


def test_a_typed_name_is_enough_without_a_tmdb_key():
    plan = build_review_plan(
        tv_job(tmdb_id=None), [episode(0, "S01E01", 0.95, state="matched")], tmdb_configured=False
    )
    assert plan.primary_action.code == "file_episodes"


def test_a_job_not_in_review_has_nothing_to_do():
    plan = build_review_plan(tv_job(state="ripping"), [title(0, state="ripping")])
    assert plan.primary_action.code == "none"
    assert plan.primary_action.enabled is False
    assert by_index(plan)[0].reason.code == "in_progress"


def test_an_unidentified_disc_labels_its_main_group_tracks():
    plan = build_review_plan(job(content_type="unknown"), [title(0)])
    assert group(plan, "episodes").label == "Tracks"


def test_titles_come_back_in_disc_order_whatever_order_they_arrive_in():
    disc, titles = blade_runner_48()
    plan = build_review_plan(disc, list(reversed(titles)), extras_policy="skip")
    assert [t.title_index for t in plan.tracks] == list(range(48))


# --- the endpoint ------------------------------------------------------------------


@pytest.fixture
async def client():
    from app.database import get_session
    from app.main import app
    from tests.unit.conftest import _unit_session_factory

    async def session_override():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = session_override
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
            yield c
    finally:
        app.dependency_overrides.pop(get_session, None)


@pytest.mark.asyncio
async def test_endpoint_serves_the_plan_for_a_stored_disc(client, monkeypatch):
    from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
    from app.services import config_service
    from tests.unit.conftest import _unit_session_factory

    monkeypatch.setattr(
        config_service,
        "get_config",
        AsyncMock(return_value=SimpleNamespace(extras_policy="skip", tmdb_api_key="k")),
    )
    disc, titles = blade_runner_48()
    async with _unit_session_factory() as session:
        stored = DiscJob(
            drive_id="TEST:",
            volume_label="BLADE_RUNNER",
            content_type=ContentType.MOVIE,
            state=JobState.REVIEW_NEEDED,
            detected_title=disc.detected_title,
            tmdb_id=disc.tmdb_id,
            review_reason=disc.review_reason,
        )
        session.add(stored)
        await session.commit()
        await session.refresh(stored)
        for t in titles:
            session.add(
                DiscTitle(
                    job_id=stored.id,
                    title_index=t.title_index,
                    duration_seconds=t.duration_seconds,
                    state=TitleState(t.state),
                    match_details=t.match_details,
                    is_extra=t.is_extra,
                    is_selected=t.is_selected,
                    source_filename=t.source_filename,
                    segment_map=t.segment_map,
                    video_resolution=t.video_resolution,
                    output_filename=t.output_filename,
                )
            )
        await session.commit()
        job_id = stored.id

    response = await client.get(f"/api/jobs/{job_id}/review-plan")

    assert response.status_code == 200
    body = response.json()
    assert body["job_id"] == job_id
    assert body["content_type"] == "movie"
    assert body["extras_policy"] == "skip"
    assert [g["key"] for g in body["groups"]][:3] == ["features", "alternates", "extras"]
    assert body["groups"][2]["collapsed"] is True
    assert len(body["tracks"]) == 48
    assert (
        body["primary_action"]["label"] == "Add #0 to the library as the movie, delete 6 other rips"
    )
    assert body["primary_action"]["keeps_extras"] == 0
    assert body["primary_action"]["deletes_rips"] == 6
    first = body["tracks"][0]
    assert first["reason"] == {
        "code": "likely_original",
        "text": "Likely the original version",
        "evidence": {"minutes": 118},
    }


@pytest.mark.asyncio
async def test_endpoint_404s_for_an_unknown_job(client):
    response = await client.get("/api/jobs/999999/review-plan")
    assert response.status_code == 404


# --- library conflicts (FILE_EXISTS) -------------------------------------------


def test_a_movie_already_in_the_library_is_resolved_not_refiled():
    disc, titles = movie_library_conflict()
    plan = build_review_plan(disc, titles, extras_policy="ask")
    tracks = by_index(plan)

    # The conflicted cut is the one being filed, though it is not the longest.
    conflict = tracks[1]
    assert (conflict.group, conflict.suggested_action, conflict.reason.code) == (
        "features",
        "resolve",
        "library_conflict",
    )
    assert conflict.reason.text == f"Already in the library as {LIBRARY_MOVIE}"
    assert conflict.reason.evidence["existing_path"] == LIBRARY_MOVIE
    assert conflict.reason.evidence["conflict_resolution"] is None
    assert (tracks[0].suggested_action, tracks[0].reason.code) == ("discard", "feature_candidate")
    assert [(b.code, b.count) for b in plan.blockers] == [("library_conflict", 1)]
    action = plan.primary_action
    assert action.code == "resolve_conflict"
    assert action.label == "Already in the library: replace it or keep both"
    assert (action.enabled, action.title_id) == (True, 101)
    # Answering a conflict runs no cleanup: nothing kept, nothing deleted.
    assert (action.keeps_extras, action.deletes_rips) == (0, 0)


def test_a_recorded_existing_path_and_resolution_are_evidence():
    disc, titles = movie_library_conflict()
    titles[1].existing_file_path = "/movies/elsewhere.mkv"
    titles[1].conflict_resolution = "rename"
    evidence = by_index(build_review_plan(disc, titles))[1].reason.evidence
    assert evidence["existing_path"] == "/movies/elsewhere.mkv"
    assert evidence["conflict_resolution"] == "rename"


def test_a_tv_track_already_in_the_library_is_not_an_ordinary_match():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E02", 0.95, state="matched"),
            episode(1, "S01E03", 0.95, details=file_exists_details(LIBRARY_EPISODE, tv=True)),
            title(
                2,
                duration_seconds=300,
                matched_episode="extra",
                is_extra=True,
                details={
                    "error": "file_exists",
                    "message": "Destination file already exists: /tv/Firefly/Extras/x.mkv",
                },
            ),
        ],
    )
    tracks = by_index(plan)
    assert (tracks[1].group, tracks[1].suggested_action, tracks[1].reason.code) == (
        "episodes",
        "resolve",
        "library_conflict",
    )
    assert tracks[1].reason.evidence["existing_path"] == LIBRARY_EPISODE
    assert (tracks[2].group, tracks[2].reason.code) == ("extras", "library_conflict")
    assert tracks[2].reason.evidence["existing_path"] == "/tv/Firefly/Extras/x.mkv"
    assert [(b.code, b.count) for b in plan.blockers] == [("library_conflict", 2)]
    action = plan.primary_action
    assert action.code == "resolve_conflict"
    assert (action.enabled, action.title_id) == (False, 101)


def test_a_library_conflict_still_claims_its_episode():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E03", 0.95, details=file_exists_details(LIBRARY_EPISODE, tv=True)),
            episode(1, "S01E03", 0.9),
        ],
    )
    tracks = by_index(plan)
    assert tracks[0].reason.code == "library_conflict"
    assert tracks[1].reason.code == "episode_conflict"
    assert plan.primary_action.code == "fix_conflicts"


# --- rip-failed tracks -----------------------------------------------------------


def test_a_rip_failed_movie_cut_is_never_the_feature():
    plan = build_review_plan(
        job(),
        [
            title(
                0,
                duration_seconds=FEATURE_SECONDS,
                output_filename=None,
                details=rip_failure_details(attempts=1),
                rerip_attempts=1,
            ),
            title(1, duration_seconds=THEATRICAL_SECONDS),
        ],
    )
    tracks = by_index(plan)
    failed = tracks[0]
    assert (failed.group, failed.suggested_action, failed.reason.code) == (
        "failed",
        "rerip",
        "rip_failed",
    )
    assert failed.reason.text.startswith("The rip failed: Incomplete rip")
    assert failed.reason.evidence == {
        "error": "incomplete_rip",
        "rerip_attempts": 1,
        "rerip_possible": True,
        "auto_rerip": True,
    }
    assert tracks[1].suggested_action == "feature"
    assert [b.code for b in plan.blockers] == ["rip_failed"]
    assert plan.primary_action.code == "file_movie"
    assert plan.primary_action.title_id == 101
    assert plan.primary_action.label == "Add #1 to the library as the movie"
    assert plan.primary_action.enabled is True


def test_a_rip_failed_tv_track_is_not_unmatched():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E01", 0.95, state="matched"),
            title(
                1,
                output_filename=None,
                details=rip_failure_details("rerip_stopped", attempts=2, eligible=False),
            ),
        ],
    )
    failed = by_index(plan)[1]
    assert (failed.group, failed.reason.code) == ("failed", "rip_failed")
    assert failed.reason.evidence["auto_rerip"] is False
    assert failed.reason.evidence["rerip_attempts"] == 2
    assert [(b.code, b.count) for b in plan.blockers] == [("rip_failed", 1)]
    assert plan.primary_action.code == "file_episodes"
    assert plan.primary_action.enabled is True


def test_an_imported_disc_cannot_be_reripped():
    plan = build_review_plan(
        tv_job(drive_id="import"), [title(0, output_filename=None, details=rip_failure_details())]
    )
    assert by_index(plan)[0].reason.evidence["rerip_possible"] is False


# --- unselected cuts -------------------------------------------------------------


def test_a_cut_deleted_by_an_earlier_select_is_done_not_failed():
    plan = build_review_plan(
        job(),
        [
            title(0, duration_seconds=FEATURE_SECONDS, details=file_exists_details(LIBRARY_MOVIE)),
            title(
                1,
                duration_seconds=THEATRICAL_SECONDS,
                state="failed",
                details={"reason": "Unselected by user"},
            ),
        ],
    )
    track = by_index(plan)[1]
    assert (track.group, track.reason.code, track.suggested_action) == (
        "done",
        "unselected",
        "none",
    )
    assert indices(plan, "failed") == []


# --- held movie extras -------------------------------------------------------------


def test_filing_the_feature_keeps_held_extras_and_deletes_the_other_cut():
    disc, titles = movie_with_held_extras()
    plan = build_review_plan(disc, titles, extras_policy="ask")
    tracks = by_index(plan)
    assert {tracks[i].reason.code for i in (2, 3)} == {"held_extra"}
    assert {tracks[i].suggested_action for i in (2, 3)} == {"extra"}
    assert tracks[4].reason.code == "discarded"
    action = plan.primary_action
    assert action.label == "Add #0 to the library as the movie, keep 2 extras, delete 1 other rip"
    assert (action.keeps_extras, action.deletes_rips) == (2, 1)


def test_an_imported_movie_deletes_nothing():
    disc, titles = movie_with_held_extras()
    disc.drive_id = "import"
    action = build_review_plan(disc, titles, extras_policy="ask").primary_action
    assert action.label == "Add #0 to the library as the movie, keep 2 extras"
    assert (action.keeps_extras, action.deletes_rips) == (2, 0)


# --- a movie disc with no feature ----------------------------------------------------


def test_a_disc_with_no_feature_files_its_tracks_as_extras():
    disc, titles = bonus_disc()
    action = build_review_plan(disc, titles, extras_policy="ask").primary_action
    assert action.code == "file_as_extras"
    assert action.label == "Add 2 tracks to the library as extras of Blade Runner"
    assert action.enabled is True
    assert action.keeps_extras == 2
    assert action.title_id is None


def test_nothing_left_to_file_as_extras_offers_nothing():
    plan = build_review_plan(
        job(),
        [
            title(0, state="failed", matched_episode="skip"),
            title(1, output_filename=None, details=rip_failure_details()),
        ],
    )
    assert plan.primary_action.code == "none"
    assert plan.primary_action.enabled is False


# --- TV with an unknown season ------------------------------------------------------


def test_an_unknown_season_asks_for_the_season_before_episodes():
    plan = build_review_plan(
        tv_job(detected_season=None),
        [episode(0, "S01E01", 0.95, state="matched"), episode(1, None, 0.0)],
    )
    assert [(b.code, b.count) for b in plan.blockers] == [
        ("needs_choice", 1),
        ("season_unknown", 1),
    ]
    assert plan.primary_action.code == "choose_season"
    assert plan.primary_action.enabled is False


def test_an_unknown_season_does_not_stop_a_fully_matched_disc():
    """An all-seasons disc the matcher placed needs no season to be filed."""
    plan = build_review_plan(
        tv_job(detected_season=None),
        [episode(0, "S02E01", 0.95, state="matched"), episode(1, "S03E04", 0.9)],
    )
    assert [b.code for b in plan.blockers] == ["season_unknown"]
    assert plan.primary_action.code == "file_episodes"
    assert plan.primary_action.enabled is True


def test_an_unresolved_identity_does_not_also_ask_for_a_season():
    plan = build_review_plan(tv_job(tmdb_id=None, detected_season=None), [episode(0, None, 0.0)])
    assert "season_unknown" not in [b.code for b in plan.blockers]
    assert plan.primary_action.code == "identify"


# --- multi-episode codes -------------------------------------------------------------


def test_a_multi_episode_track_conflicts_with_an_episode_it_covers():
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, "S01E01-E02", 0.9),
            episode(1, "S01E02", 0.9),
            episode(2, "S01E03", 0.9),
        ],
    )
    tracks = by_index(plan)
    assert tracks[0].reason.code == tracks[1].reason.code == "episode_conflict"
    assert tracks[0].reason.text == "S01E02 is also claimed by #1"
    assert tracks[0].reason.evidence["shared_episodes"] == ["S01E02"]
    assert tracks[1].reason.text == "S01E02 is also claimed by #0"
    assert tracks[2].reason.code == "matched"


def test_run_on_and_gapped_multi_episode_codes_are_split():
    plan = build_review_plan(
        tv_job(),
        [episode(0, "S01E01E03", 0.9), episode(1, "S01E02", 0.9), episode(2, "s1e3", 0.9)],
    )
    tracks = by_index(plan)
    assert tracks[1].reason.code == "matched"
    assert tracks[0].reason.code == tracks[2].reason.code == "episode_conflict"
    assert tracks[0].reason.evidence["also_indices"] == [2]


# --- recorded failure messages -------------------------------------------------------


def test_a_failed_move_says_why():
    plan = build_review_plan(
        tv_job(),
        [
            episode(
                0,
                "S01E04",
                0.5,
                details={"error": "organize_failed", "message": "Permission denied"},
            )
        ],
    )
    track = by_index(plan)[0]
    assert track.reason.code == "organize_failed"
    assert track.reason.text == "Could not move this file into the library: Permission denied"
    assert track.reason.evidence["previous"] == "low_confidence"
    assert track.suggested_action == "keep"
    assert plan.primary_action.code == "file_episodes"


def test_a_review_notice_explains_a_track_without_changing_its_code():
    notice = "This track may hold several episodes; confirm the combined code."
    plan = build_review_plan(
        tv_job(),
        [
            episode(0, None, 0.0, details={"error": "multi_episode_detected", "message": notice}),
            episode(
                1, None, 0.0, details={"error": "matching_task_failed", "message": "Traceback..."}
            ),
        ],
    )
    tracks = by_index(plan)
    assert (tracks[0].reason.code, tracks[0].reason.text) == ("unmatched", notice)
    assert tracks[0].reason.evidence["notice"] == "multi_episode_detected"
    # Raw exception text is not shown.
    assert tracks[1].reason.text == "No episode matched"
    assert plan.blockers[0].count == 2


def test_a_failed_track_carries_its_error_code():
    plan = build_review_plan(
        tv_job(),
        [title(0, state="failed", details={"error": "makemkv_failed", "message": "Read error"})],
    )
    track = by_index(plan)[0]
    assert (track.reason.text, track.reason.evidence) == ("Read error", {"error": "makemkv_failed"})
