"""Rip only what's missing (the ``rip_only_missing`` setting).

A re-inserted disc skips, before the rip, the tracks Engram knows are already
in the library: the same track added by an earlier job whose file is still
there, or the episode TheDiscDB names held in the library at this quality or
better. The rule is pure (``decide_track`` / ``decide_disc``); the coordinator
step gathers the evidence against a temporary library folder and the
in-memory database; a disc left with nothing to rip completes instead of
being handed to a rip that would take "nothing selected" as "everything".

No subprocess runs here: the scan, the rip and the eject are stubs.
"""

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import text
from sqlmodel import select

import app.database as _db
import app.services.job_manager  # noqa: F401 (loaded for sys.modules)
from app.core.discdb_classifier import DiscDbTitleMapping
from app.core.organizer import tv_episode_destination
from app.core.review_plan import build_review_plan
from app.models.app_config import AppConfig
from app.models.disc_job import ContentType, DiscJob, DiscTitle, JobState, TitleState
from app.services import config_service
from app.services import identification_coordinator as idc
from app.services.job_state_machine import JobStateMachine
from app.services.library_presence import (
    IN_LIBRARY_KEY,
    NOTHING_MISSING_MESSAGE,
    DiscDbHit,
    SameDiscRip,
    TrackEvidence,
    decide_disc,
    decide_track,
    is_in_library_skip,
    nothing_left_to_rip,
)

LABEL = "GOTUHD_S1_D1"
SHOW = "Game of Thrones"
TMDB_ID = 1399
SIZE = 32_265_867_264


def async_session():
    return _db.async_session()


# --- The rule, pure -------------------------------------------------------


def _filed(job_id=78, path="/lib/GoT - S01E02.mkv", *, exists=True, outcome="filed"):
    return SameDiscRip(
        job_id=job_id, outcome=outcome, filed_as="S01E02", library_path=path, exists=exists
    )


@pytest.mark.unit
class TestRule:
    def test_same_disc_added_before_and_still_there_is_skipped(self):
        hit = decide_track(TrackEvidence(1, "4K", same_disc=[_filed()]))
        assert hit is not None
        assert hit.reason == "Already in the library: S01E02 (from job 78)"
        assert hit.evidence == "same_disc"
        assert hit.details() == {
            IN_LIBRARY_KEY: {
                "evidence": "same_disc",
                "episode": "S01E02",
                "library_path": "/lib/GoT - S01E02.mkv",
                "job_id": 78,
            }
        }

    def test_same_disc_file_gone_is_not_skipped(self):
        assert decide_track(TrackEvidence(1, "4K", same_disc=[_filed(exists=False)])) is None

    @pytest.mark.parametrize(
        "outcome", ["extra", "skipped", "discarded", "did_not_rip", "in_review", "unfinished"]
    )
    def test_same_disc_outcome_other_than_filed_is_not_skipped(self, outcome):
        track = TrackEvidence(1, "4K", same_disc=[_filed(outcome=outcome)])
        assert decide_track(track) is None

    def test_an_older_job_that_added_it_counts_when_a_newer_one_did_not(self):
        newer = _filed(job_id=90, outcome="did_not_rip", path=None, exists=False)
        hit = decide_track(TrackEvidence(1, "4K", same_disc=[newer, _filed(job_id=78)]))
        assert hit is not None and hit.job_id == 78

    @pytest.mark.parametrize(
        ("library", "disc"), [("4K", "4K"), ("4K", "1080p"), ("1080p", "480p")]
    )
    def test_discdb_episode_held_at_equal_or_higher_quality_is_skipped(self, library, disc):
        hit = decide_track(
            TrackEvidence(
                1,
                disc,
                discdb=DiscDbHit(
                    "S01E02", "/lib/x.mkv", library_resolution=library, library_job_id=5
                ),
            )
        )
        assert hit is not None
        assert hit.reason == "Already in the library: S01E02"
        assert hit.evidence == "discdb"

    @pytest.mark.parametrize(
        ("library", "disc"),
        [("1080p", "4K"), ("480p", "1080p"), (None, "4K"), ("Unknown", "4K"), ("4K", None)],
    )
    def test_discdb_episode_held_at_lower_or_unknown_quality_is_not_skipped(self, library, disc):
        track = TrackEvidence(
            1, disc, discdb=DiscDbHit("S01E02", "/lib/x.mkv", library_resolution=library)
        )
        assert decide_track(track) is None

    def test_discdb_episode_not_in_the_library_is_not_skipped(self):
        assert decide_track(TrackEvidence(1, "4K", discdb=DiscDbHit("S01E02", None))) is None

    def test_no_evidence_skips_nothing(self):
        assert decide_disc([TrackEvidence(0, "4K"), TrackEvidence(1, "4K")], is_movie=False) == {}

    def test_a_movie_disc_is_skipped_all_or_nothing(self):
        feature = TrackEvidence(0, "4K", same_disc=[_filed()])
        extra = TrackEvidence(1, "4K")
        assert decide_disc([feature, extra], is_movie=True) == {}
        assert set(decide_disc([feature], is_movie=True)) == {0}
        # TV skips per track.
        assert set(decide_disc([feature, extra], is_movie=False)) == {0}

    def test_nothing_left_to_rip(self):
        skip = json.dumps({"auto_skipped": True, IN_LIBRARY_KEY: {"episode": "S01E01"}})
        mine = SimpleNamespace(
            state=TitleState.SKIPPED, is_selected=False, match_details=skip, output_filename=None
        )
        other = SimpleNamespace(
            state=TitleState.SKIPPED,
            is_selected=False,
            match_details=json.dumps({"auto_skipped": True, "duplicate_of": 1}),
            output_filename=None,
        )
        pending = SimpleNamespace(
            state=TitleState.PENDING, is_selected=True, match_details=None, output_filename=None
        )
        assert nothing_left_to_rip([mine, other])
        assert not nothing_left_to_rip([mine, pending])
        # Emptied by another rule only: today's behaviour, not this rule's.
        assert not nothing_left_to_rip([other])


# --- The coordinator step ---------------------------------------------------


@pytest.fixture(autouse=True)
async def _clean_db():
    await _db.init_db()
    async with async_session() as s:
        await s.execute(text("DELETE FROM disc_titles"))
        await s.execute(text("DELETE FROM disc_jobs"))
        await s.commit()


@pytest.fixture
def env(monkeypatch, tmp_path):
    """The setting on, a temporary TV library, captured title broadcasts."""
    library = tmp_path / "tv"
    library.mkdir()
    cfg = AppConfig(library_tv_path=str(library), rip_only_missing=True)

    async def fake_get_config():
        return cfg

    monkeypatch.setattr(config_service, "get_config", fake_get_config)
    updates: list[tuple[int, str]] = []

    async def record(job_id, title_id, state, **kwargs):
        updates.append((title_id, state))

    monkeypatch.setattr(idc.ws_manager, "broadcast_title_update", record)
    return SimpleNamespace(cfg=cfg, library=library, updates=updates)


def _coordinator(mappings=None):
    coord = idc.IdentificationCoordinator.__new__(idc.IdentificationCoordinator)
    coord._get_discdb_mappings = lambda job_id: mappings or []
    return coord


def _episode_path(library: Path, code: str) -> Path:
    return tv_episode_destination(
        SHOW, code, ".mkv", library, tmdb_id=str(TMDB_ID), cfg=AppConfig()
    )


async def _job(*, state=JobState.COMPLETED, content_type=ContentType.TV, **kw) -> int:
    async with async_session() as s:
        job = DiscJob(
            drive_id="E:",
            volume_label=LABEL,
            state=state,
            content_type=content_type,
            detected_title=SHOW,
            tmdb_id=TMDB_ID,
            detected_season=1,
            staging_path="/tmp/staging",
            **kw,
        )
        s.add(job)
        await s.commit()
        await s.refresh(job)
        return job.id


async def _title(job_id, index, *, state=TitleState.PENDING, resolution="4K", **kw) -> int:
    async with async_session() as s:
        title = DiscTitle(
            job_id=job_id,
            title_index=index,
            source_filename=f"0080{index}.mpls",
            file_size_bytes=SIZE + index,
            duration_seconds=3400 + index,
            video_resolution=resolution,
            state=state,
            is_selected=state == TitleState.PENDING,
            **kw,
        )
        s.add(title)
        await s.commit()
        await s.refresh(title)
        return title.id


async def _earlier_disc_added(library: Path, codes: dict[int, str], *, write=True) -> int:
    """An earlier job of the same disc that added ``codes`` (index → episode)."""
    earlier = await _job()
    for index, code in codes.items():
        path = _episode_path(library, code)
        if write:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
        await _title(
            earlier,
            index,
            state=TitleState.COMPLETED,
            matched_episode=code,
            organized_to=str(path),
        )
    return earlier


async def _new_disc(indices=(1, 2, 3), *, resolution="4K", **kw) -> int:
    job_id = await _job(state=JobState.IDENTIFYING, **kw)
    for index in indices:
        await _title(job_id, index, resolution=resolution)
    return job_id


async def _run_step(job_id, coord=None, *, trust_identity=True):
    coord = coord or _coordinator()
    async with async_session() as s:
        await coord._skip_already_in_library_before_rip(s, job_id, trust_identity=trust_identity)


async def _titles(job_id) -> dict[int, DiscTitle]:
    async with async_session() as s:
        rows = await s.execute(select(DiscTitle).where(DiscTitle.job_id == job_id))
        return {t.title_index: t for t in rows.scalars().all()}


def _details(title) -> dict:
    return json.loads(title.match_details)


@pytest.mark.unit
class TestSameDisc:
    async def test_added_before_and_file_present_is_skipped(self, env):
        earlier = await _earlier_disc_added(env.library, {1: "S01E01", 2: "S01E02"})
        job_id = await _new_disc()

        await _run_step(job_id)

        titles = await _titles(job_id)
        for index, code in ((1, "S01E01"), (2, "S01E02")):
            assert titles[index].state == TitleState.SKIPPED
            assert titles[index].is_selected is False
            details = _details(titles[index])
            assert details["reason"] == f"Already in the library: {code} (from job {earlier})"
            assert details["auto_skipped"] is True and details["skipped"] is True
            assert details[IN_LIBRARY_KEY]["evidence"] == "same_disc"
            assert details[IN_LIBRARY_KEY]["episode"] == code
            assert details[IN_LIBRARY_KEY]["job_id"] == earlier
        # The one the earlier rip missed is ripped.
        assert titles[3].state == TitleState.PENDING and titles[3].is_selected
        assert sorted(state for _, state in env.updates) == ["skipped", "skipped"]

    async def test_file_gone_is_not_skipped(self, env):
        await _earlier_disc_added(env.library, {1: "S01E01"}, write=False)
        job_id = await _new_disc()

        await _run_step(job_id)

        assert all(t.state == TitleState.PENDING for t in (await _titles(job_id)).values())

    async def test_prior_outcome_not_added_is_not_skipped(self, env):
        earlier = await _job()
        path = _episode_path(env.library, "S01E01")
        path.parent.mkdir(parents=True)
        path.write_bytes(b"x")
        # Ripped, but left in review: nothing was added, whatever the library holds.
        await _title(earlier, 1, state=TitleState.REVIEW, matched_episode="S01E01")
        await _title(earlier, 2, state=TitleState.SKIPPED)
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator())

        assert all(t.state == TitleState.PENDING for t in (await _titles(job_id)).values())

    async def test_movie_already_added_from_this_disc_is_skipped(self, env, tmp_path):
        feature = tmp_path / "movies" / "Dune (2021)" / "Dune (2021).mkv"
        feature.parent.mkdir(parents=True)
        feature.write_bytes(b"x")
        earlier = await _job(content_type=ContentType.MOVIE)
        await _title(earlier, 0, state=TitleState.COMPLETED, organized_to=str(feature))
        job_id = await _new_disc((0,), content_type=ContentType.MOVIE)

        await _run_step(job_id)

        title = (await _titles(job_id))[0]
        assert title.state == TitleState.SKIPPED
        assert (
            _details(title)["reason"] == f"Already in the library: Dune (2021) (from job {earlier})"
        )


@pytest.mark.unit
class TestDiscDb:
    MAPPINGS = [
        DiscDbTitleMapping(index=1, title_type="Episode", season=1, episode=1),
        DiscDbTitleMapping(index=2, title_type="Episode", season=1, episode=2),
        DiscDbTitleMapping(index=3, title_type="Episode", season=1, episode=3),
    ]

    async def _library_from(self, library, code, resolution):
        """An episode added by an Engram rip (of another disc) at ``resolution``."""
        other = await _job()
        other_job = other
        path = _episode_path(library, code)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
        async with async_session() as s:
            s.add(
                DiscTitle(
                    job_id=other_job,
                    title_index=9,
                    source_filename="other.m2ts",
                    file_size_bytes=1,
                    duration_seconds=1,
                    video_resolution=resolution,
                    state=TitleState.COMPLETED,
                    matched_episode=code,
                    organized_to=str(path),
                )
            )
            await s.commit()
        return other_job

    @pytest.mark.parametrize("library_resolution", ["4K"])
    async def test_episode_present_at_equal_quality_is_skipped(self, env, library_resolution):
        await self._library_from(env.library, "S01E02", library_resolution)
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator(self.MAPPINGS))

        titles = await _titles(job_id)
        assert titles[2].state == TitleState.SKIPPED
        details = _details(titles[2])
        assert details["reason"] == "Already in the library: S01E02"
        assert details[IN_LIBRARY_KEY]["evidence"] == "discdb"
        assert titles[1].state == titles[3].state == TitleState.PENDING

    async def test_episode_present_at_higher_quality_is_skipped(self, env):
        await self._library_from(env.library, "S01E02", "4K")
        job_id = await _new_disc(resolution="1080p")

        await _run_step(job_id, _coordinator(self.MAPPINGS))

        assert (await _titles(job_id))[2].state == TitleState.SKIPPED

    @pytest.mark.parametrize("library_resolution", ["1080p", "480p", None, "Unknown"])
    async def test_lower_or_unknown_quality_is_not_skipped(self, env, library_resolution):
        await self._library_from(env.library, "S01E02", library_resolution)
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator(self.MAPPINGS))

        assert (await _titles(job_id))[2].state == TitleState.PENDING

    async def test_a_file_engram_did_not_add_is_unknown_quality(self, env):
        path = _episode_path(env.library, "S01E02")
        path.parent.mkdir(parents=True)
        path.write_bytes(b"x")
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator(self.MAPPINGS))

        assert (await _titles(job_id))[2].state == TitleState.PENDING

    async def test_untrusted_identity_does_not_use_thediscdb(self, env):
        await self._library_from(env.library, "S01E02", "4K")
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator(self.MAPPINGS), trust_identity=False)

        assert (await _titles(job_id))[2].state == TitleState.PENDING

    async def test_a_show_on_another_numbering_does_not_use_thediscdb(self, env):
        await self._library_from(env.library, "S01E02", "4K")
        env.cfg.episode_ordering_preference = "dvd"
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator(self.MAPPINGS))

        assert (await _titles(job_id))[2].state == TitleState.PENDING

    async def test_a_movie_in_the_library_from_another_disc_is_never_skipped(self, env):
        mappings = [DiscDbTitleMapping(index=0, title_type="MainMovie")]
        job_id = await _new_disc((0,), content_type=ContentType.MOVIE)

        await _run_step(job_id, _coordinator(mappings))

        assert (await _titles(job_id))[0].state == TitleState.PENDING


@pytest.mark.unit
class TestStep:
    async def test_no_evidence_skips_nothing(self, env):
        job_id = await _new_disc()

        await _run_step(job_id, _coordinator(TestDiscDb.MAPPINGS))

        assert all(t.state == TitleState.PENDING for t in (await _titles(job_id)).values())
        assert env.updates == []

    @pytest.mark.parametrize("setting", [False, None])
    async def test_setting_off_does_nothing(self, env, monkeypatch, setting):
        await _earlier_disc_added(env.library, {1: "S01E01", 2: "S01E02", 3: "S01E03"})
        if setting is None:
            # A config stub from before the setting existed means off.
            async def old_config():
                return SimpleNamespace(library_tv_path=str(env.library))

            monkeypatch.setattr(config_service, "get_config", old_config)
        else:
            env.cfg.rip_only_missing = False
        job_id = await _new_disc()

        await _run_step(job_id)

        assert all(t.state == TitleState.PENDING for t in (await _titles(job_id)).values())
        assert env.updates == []

    async def test_a_corrected_identity_puts_back_its_own_skips_only(self, env):
        """Run again (identity corrected before the rip): this rule's skips are
        weighed afresh; another rule's skip is left alone."""
        await _earlier_disc_added(env.library, {1: "S01E01"})
        job_id = await _new_disc((1, 2))
        await _run_step(job_id)
        async with async_session() as s:
            other = (
                await s.execute(
                    select(DiscTitle).where(DiscTitle.job_id == job_id, DiscTitle.title_index == 2)
                )
            ).scalar_one()
            other.state = TitleState.SKIPPED
            other.is_selected = False
            other.match_details = json.dumps({"auto_skipped": True, "duplicate_of": 1})
            await s.commit()
        # The library file goes away before the second look.
        _episode_path(env.library, "S01E01").unlink()

        await _run_step(job_id)

        titles = await _titles(job_id)
        assert titles[1].state == TitleState.PENDING and titles[1].is_selected
        assert titles[1].match_details is None
        assert _details(titles[2])["duplicate_of"] == 1

    async def test_skipped_track_is_settled_in_review_not_an_extra(self, env):
        earlier = await _earlier_disc_added(env.library, {1: "S01E01"})
        job_id = await _new_disc((1, 2))
        await _run_step(job_id)

        async with async_session() as s:
            job = await s.get(DiscJob, job_id)
            titles = (
                (await s.execute(select(DiscTitle).where(DiscTitle.job_id == job_id)))
                .scalars()
                .all()
            )
            plan = build_review_plan(job, list(titles), extras_policy="skip")
        track = next(t for t in plan.tracks if t.title_index == 1)
        assert track.group == "done"
        assert track.suggested_action == "none"
        assert track.reason.code == "already_in_library"
        assert track.reason.text == f"Already in the library: S01E01 (from job {earlier})"
        assert track.reason.evidence["episode"] == "S01E01"
        assert track.reason.evidence["job_id"] == earlier

    async def test_unskip_restores_the_track(self, env, monkeypatch):
        import sys

        jm = sys.modules["app.services.job_manager"]

        await _earlier_disc_added(env.library, {1: "S01E01"})
        job_id = await _new_disc((1, 2))
        await _run_step(job_id)
        title_id = (await _titles(job_id))[1].id
        monkeypatch.setattr(jm.ws_manager, "broadcast_title_update", AsyncMock())

        assert await jm.job_manager.unskip_rip_title(job_id, title_id) is True

        title = (await _titles(job_id))[1]
        assert title.state == TitleState.PENDING and title.is_selected
        assert not is_in_library_skip(title)


@pytest.mark.unit
class TestShortFilterAfterTheStep:
    """Tracks this rule skipped are still episodes on the disc: they keep
    counting toward the disc's episode length when the short-track filter runs
    next (the fork's side of upstream #989)."""

    async def _disc_with_extras(self, env, monkeypatch):
        from app.matcher import tmdb_client

        env.cfg.extras_policy = "skip"
        monkeypatch.setattr(
            tmdb_client,
            "fetch_season_episode_runtimes",
            MagicMock(return_value=[62, 56, 58, 56, 55, 53, 58, 59, 57, 53]),
        )
        await _earlier_disc_added(env.library, {1: "S01E01", 2: "S01E02", 3: "S01E03"})
        job_id = await _new_disc(indices=(1, 2, 3, 4))
        async with async_session() as s:
            for index, seconds in ((5, 300), (6, 330), (7, 360), (8, 390)):
                s.add(
                    DiscTitle(
                        job_id=job_id,
                        title_index=index,
                        source_filename=f"0001{index}.m2ts",
                        file_size_bytes=500_000_000 + index,
                        duration_seconds=seconds,
                        video_resolution="4K",
                        state=TitleState.PENDING,
                        is_selected=True,
                    )
                )
            await s.commit()
        return job_id

    async def _run_short_filter(self, job_id):
        coord = _coordinator()
        async with async_session() as s:
            job = await s.get(DiscJob, job_id)
            await coord._skip_short_titles_before_rip(
                job, s, job_id, trust_identity=True, content_type_settled=True
            )

    async def test_one_missing_episode_still_gets_its_extras_skipped(self, env, monkeypatch):
        """Three of the four episodes are in the library. The one left is too few
        to say how long an episode is, so without the skipped three the
        featurettes would set the length and all of them would rip."""
        job_id = await self._disc_with_extras(env, monkeypatch)
        await _run_step(job_id)

        await self._run_short_filter(job_id)

        titles = await _titles(job_id)
        assert sorted(i for i, t in titles.items() if t.is_selected) == [4]
        for index in (5, 6, 7, 8):
            assert titles[index].state == TitleState.SKIPPED
            assert _details(titles[index])["reason"].startswith("Short track")

    async def test_a_library_skip_keeps_its_reason(self, env, monkeypatch):
        job_id = await self._disc_with_extras(env, monkeypatch)
        await _run_step(job_id)

        await self._run_short_filter(job_id)

        titles = await _titles(job_id)
        for index in (1, 2, 3):
            assert is_in_library_skip(titles[index])
            assert _details(titles[index])["reason"].startswith("Already in the library")

    async def test_without_library_skips_the_filter_is_unchanged(self, env, monkeypatch):
        """Nothing in the library: the four episodes set the length themselves."""
        env.cfg.rip_only_missing = False
        job_id = await self._disc_with_extras(env, monkeypatch)
        await _run_step(job_id)

        await self._run_short_filter(job_id)

        titles = await _titles(job_id)
        assert sorted(i for i, t in titles.items() if t.is_selected) == [1, 2, 3, 4]


@pytest.mark.unit
class TestIdentifyWiring:
    async def test_identify_disc_runs_the_step_before_the_rip(self, env, monkeypatch):
        """Through identify_disc, on a scan of the same disc as an earlier job."""
        import app.core.snapshot as snapshot_mod
        from app.core.analyst import TitleInfo
        from tests.unit.test_identify_rip_first_gates import _bare_coord, _make_analysis

        monkeypatch.setattr(idc, "async_session", _db.async_session)
        monkeypatch.setattr(snapshot_mod, "save_snapshot", lambda *a, **k: None)
        monkeypatch.setattr(idc, "_resolve_show_year", lambda tmdb_id, signal=None: None)
        monkeypatch.setattr(idc.ws_manager, "broadcast_job_update", AsyncMock())
        monkeypatch.setattr(idc.ws_manager, "broadcast_titles_discovered", AsyncMock())

        earlier = await _earlier_disc_added(env.library, {1: "S01E01"})
        async with async_session() as s:
            job = DiscJob(
                drive_id="E:", volume_label=LABEL, state=JobState.IDENTIFYING, staging_path="/tmp/s"
            )
            s.add(job)
            await s.commit()
            await s.refresh(job)
            job_id = job.id
        scan = [
            TitleInfo(
                index=i,
                duration_seconds=3400 + i,
                size_bytes=SIZE + i,
                chapter_count=8,
                source_filename=f"0080{i}.mpls",
                video_resolution="4K",
            )
            for i in (1, 2)
        ]
        analysis = _make_analysis(ContentType.TV, SHOW, season=1, tmdb_id=TMDB_ID)
        coord = _bare_coord(analysis, scan, LABEL)
        coord._start_tv_subtitle_prefetch = AsyncMock()

        await coord.identify_disc(job_id)

        titles = await _titles(job_id)
        assert titles[1].state == TitleState.SKIPPED
        assert _details(titles[1])[IN_LIBRARY_KEY]["job_id"] == earlier
        assert titles[2].state == TitleState.PENDING
        coord._run_ripping.assert_awaited_once_with(job_id)


# --- Everything skipped ------------------------------------------------------


@pytest.fixture
def manager(monkeypatch):
    import sys

    jm = sys.modules["app.services.job_manager"]

    async def _noop(*_a, **_k):
        return None

    monkeypatch.setattr(jm.job_manager, "_send_discord_notification", _noop)
    release = AsyncMock(return_value=True)
    monkeypatch.setattr(jm.job_manager, "_release_drive", release)
    monkeypatch.setattr(jm.ws_manager, "broadcast_job_update", AsyncMock())
    return SimpleNamespace(jm=jm.job_manager, release=release)


async def _all_skipped_job(state=JobState.RIPPING) -> int:
    async with async_session() as s:
        job = DiscJob(
            drive_id="E:",
            volume_label=LABEL,
            state=state,
            content_type=ContentType.TV,
            staging_path="/tmp/staging",
        )
        s.add(job)
        await s.commit()
        await s.refresh(job)
        job_id = job.id
        for index in (1, 2):
            s.add(
                DiscTitle(
                    job_id=job_id,
                    title_index=index,
                    duration_seconds=3400,
                    state=TitleState.SKIPPED,
                    is_selected=False,
                    match_details=json.dumps(
                        {
                            "reason": f"Already in the library: S01E0{index}",
                            "skipped": True,
                            "auto_skipped": True,
                            IN_LIBRARY_KEY: {"evidence": "discdb", "episode": f"S01E0{index}"},
                        }
                    ),
                )
            )
        await s.commit()
    return job_id


@pytest.mark.unit
class TestNothingMissing:
    @pytest.mark.parametrize("state", [JobState.RIPPING, JobState.BACKING_UP])
    async def test_completes_with_a_message_and_releases_the_drive(self, manager, state):
        job_id = await _all_skipped_job(state)

        assert await manager.jm._finish_if_nothing_missing(job_id) is True

        async with async_session() as s:
            job = await s.get(DiscJob, job_id)
        assert job.state == JobState.COMPLETED
        assert job.review_reason == NOTHING_MISSING_MESSAGE
        manager.release.assert_awaited_once()
        assert manager.release.await_args.args[:2] == (job_id, "E:")

    async def test_run_ripping_never_reaches_the_rip(self, manager, monkeypatch):
        job_id = await _all_skipped_job()
        extractor = MagicMock()
        monkeypatch.setattr(manager.jm, "_extractor", extractor)

        await manager.jm._run_ripping(job_id)

        async with async_session() as s:
            assert (await s.get(DiscJob, job_id)).state == JobState.COMPLETED
        assert extractor.method_calls == []

    async def test_a_disc_with_something_to_rip_is_left_to_the_rip(self, manager):
        job_id = await _all_skipped_job()
        async with async_session() as s:
            s.add(
                DiscTitle(
                    job_id=job_id,
                    title_index=3,
                    duration_seconds=3400,
                    state=TitleState.PENDING,
                    is_selected=True,
                )
            )
            await s.commit()

        assert await manager.jm._finish_if_nothing_missing(job_id) is False
        manager.release.assert_not_awaited()

    def test_backing_up_may_complete(self):
        assert JobState.COMPLETED in JobStateMachine.VALID_TRANSITIONS[JobState.BACKING_UP]
