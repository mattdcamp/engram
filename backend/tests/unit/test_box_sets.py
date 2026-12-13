"""Box-set mode rules (app.services.box_sets) as pure functions, plus the identify hook.

Season pre-fill order, the "clearly something else" guard, the film
preference, progress against a temp-dir library with a stubbed TMDB, and
identify_disc taking (or declining) the set's identity. Nothing here reaches
TMDB, MakeMKV or the real database.
"""

from __future__ import annotations

import json
from datetime import date

import pytest

import app.services.identification_coordinator as idc
from app.core.analyst import DiscAnalysisResult, TitleInfo
from app.core.discdb_classifier import DiscDbSignal, DiscDbTitleMapping
from app.core.tmdb_classifier import TmdbSignal
from app.models import BoxSet, DiscJob, JobState
from app.models.disc_job import ContentType
from app.services import box_sets
from app.services.box_sets import SetDisc
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_identify_rip_first_gates import (
    _GATE_TITLES,
    _bare_coord,
    _job_titles,
    _reload_job,
    _seed_identifying_job,
    gate_env,  # noqa: F401 (pytest fixture)
)

GOT = 1399
TODAY = date(2026, 12, 12)


def _got(**kwargs) -> BoxSet:
    values = dict(
        id=1,
        kind="tv",
        name="Game of Thrones",
        tmdb_id=GOT,
        year=2011,
        season_first=1,
        season_last=8,
    )
    values.update(kwargs)
    return BoxSet(**values)


def _analysis(
    content_type=ContentType.TV,
    name=None,
    *,
    tmdb_id=None,
    season=None,
    confidence=0.5,
    signal=None,
    discdb=None,
    needs_review=False,
    unconfirmed=False,
    source="heuristic",
    titles=None,
):
    result = DiscAnalysisResult(content_type=content_type, confidence=confidence)
    result.detected_name = name
    result.tmdb_name = name if tmdb_id else None
    result.tmdb_id = tmdb_id
    result.detected_season = season
    result.needs_review = needs_review
    result.identity_unconfirmed = unconfirmed
    result.classification_source = source
    result.titles = titles or []
    result._tmdb_signal = signal
    result._discdb_signal = discdb
    return result


def _disc(job_id, season, disc_number, outcome="added", episodes=None):
    return SetDisc(
        job_id=job_id,
        label=f"GOT_S{season}D{disc_number}",
        season=season,
        disc_number=disc_number,
        tmdb_id=GOT,
        outcome=outcome,
        episodes={season: set(episodes or [])},
    )


# --- the season pre-fill ----------------------------------------------------------


class TestSeasonOrder:
    def test_label_wins_over_discdb_and_next(self):
        assert box_sets.decide_season(3, 4, (5, 1)) == (3, "label")

    def test_discdb_wins_over_next(self):
        assert box_sets.decide_season(None, 4, (5, 1)) == (4, "discdb")

    def test_next_when_nothing_on_the_disc(self):
        assert box_sets.decide_season(None, None, (5, 2)) == (5, "next")

    def test_nothing_known(self):
        assert box_sets.decide_season(None, None, None) == (None, None)

    def test_label_season_from_volume_label_or_disc_name(self):
        assert box_sets.label_season("GAME_OF_THRONES_S2_D3", "", None) == 2
        assert box_sets.label_season("BLURAY", "Game of Thrones Season 4 Disc 1", None) == 4
        assert box_sets.label_season("DISC_1", "", None) is None
        # Identification's own reading (a half-season label fixed up) wins.
        assert box_sets.label_season("SHOW_S45", "", 4) == 4

    def test_discdb_season_from_mappings_then_slug(self):
        signal = DiscDbSignal(
            content_type=ContentType.TV,
            confidence=0.95,
            matched_title="Game of Thrones",
            disc_slug="S02D03",
            title_mappings=[
                DiscDbTitleMapping(index=0, title_type="Episode", season=2, episode=5),
                DiscDbTitleMapping(index=1, title_type="Episode", season=2, episode=6),
                DiscDbTitleMapping(index=2, title_type="Extra"),
            ],
        )
        assert box_sets.discdb_season(signal) == (2, 3)
        slug_only = DiscDbSignal(
            content_type=ContentType.TV, confidence=0.95, matched_title="X", disc_slug="S05D01"
        )
        assert box_sets.discdb_season(slug_only) == (5, 1)
        assert box_sets.discdb_season(None) == (None, None)


class TestNextDisc:
    SEASONS = [1, 2, 3]

    def test_first_incomplete_season_with_no_discs(self):
        missing = {1: [], 2: [1, 2, 3], 3: [1, 2]}
        assert box_sets.next_disc(self.SEASONS, missing, []) == (2, 1)

    def test_continues_the_season_of_the_last_disc(self):
        # S1 has a hole (a bad disc), but the user is working through S2.
        missing = {1: [9], 2: [5, 6, 7, 8, 9, 10], 3: [1]}
        discs = [_disc(10, 2, 1, episodes=[1, 2]), _disc(11, 2, 2, episodes=[3, 4])]
        assert box_sets.next_disc(self.SEASONS, missing, discs) == (2, 3)

    def test_episodes_on_ripped_discs_count_as_covered(self):
        # S2's last episodes are on a disc still in review: S2 is done, go to S3.
        missing = {1: [], 2: [9, 10], 3: [1, 2]}
        discs = [_disc(12, 2, 4, outcome="review", episodes=[9, 10])]
        assert box_sets.next_disc(self.SEASONS, missing, discs) == (3, 1)

    def test_a_failed_disc_is_expected_again(self):
        missing = {1: [], 2: [3, 4, 5], 3: [1]}
        discs = [
            _disc(10, 2, 1, episodes=[1, 2]),
            _disc(11, 2, 2, outcome="failed", episodes=[3, 4]),
        ]
        assert box_sets.next_disc(self.SEASONS, missing, discs) == (2, 2)

    def test_after_the_last_season_wraps_to_the_first_incomplete(self):
        missing = {1: [4], 2: [], 3: []}
        discs = [_disc(13, 3, 3, episodes=[9, 10])]
        assert box_sets.next_disc(self.SEASONS, missing, discs) == (1, 1)

    def test_unknown_season_counts_as_incomplete(self):
        assert box_sets.next_disc([1, 2], {1: [], 2: None}, []) == (2, 1)

    def test_none_when_everything_is_covered(self):
        assert box_sets.next_disc(self.SEASONS, {1: [], 2: [], 3: []}, []) is None


# --- "clearly something else" -------------------------------------------------------


def _popular(tmdb_id, name, content_type=ContentType.TV, confidence=0.85, **kw):
    return TmdbSignal(content_type, confidence, tmdb_id=tmdb_id, tmdb_name=name, **kw)


class TestNotPartGuard:
    def test_strong_label_identification_of_another_show(self):
        signal = _popular(1396, "Breaking Bad")
        analysis = _analysis(name="Breaking Bad", tmdb_id=1396, confidence=0.9, signal=signal)
        assert box_sets.not_part_reason(_got(), analysis) == (
            'The disc label reads as "Breaking Bad"'
        )

    def test_strong_identification_of_a_film(self):
        signal = _popular(27205, "Inception", ContentType.MOVIE)
        analysis = _analysis(
            ContentType.MOVIE, "Inception", tmdb_id=27205, confidence=0.95, signal=signal
        )
        assert "(a film)" in box_sets.not_part_reason(_got(), analysis)

    def test_a_film_sharing_the_show_s_numeric_id_is_still_other(self):
        signal = _popular(GOT, "Some Film", ContentType.MOVIE)
        analysis = _analysis(
            ContentType.MOVIE, "Some Film", tmdb_id=GOT, confidence=0.9, signal=signal
        )
        assert box_sets.not_part_reason(_got(), analysis) is not None

    @pytest.mark.parametrize(
        "change",
        [
            {"confidence": 0.84},  # overall below the bar
            {"needs_review": True},
            {"unconfirmed": True},
        ],
    )
    def test_weak_identification_does_not_count(self, change):
        signal = _popular(1396, "Breaking Bad")
        values = dict(name="Breaking Bad", tmdb_id=1396, confidence=0.9, signal=signal)
        values.update(change)
        assert box_sets.not_part_reason(_got(), _analysis(**values)) is None

    def test_unpopular_or_ambiguous_tmdb_hit_does_not_count(self):
        weak = _popular(555, "Got", confidence=0.70)
        assert (
            box_sets.not_part_reason(
                _got(), _analysis(name="Got", tmdb_id=555, confidence=0.9, signal=weak)
            )
            is None
        )
        twins = _popular(555, "Got", ambiguous_identity=True)
        assert (
            box_sets.not_part_reason(
                _got(), _analysis(name="Got", tmdb_id=555, confidence=0.9, signal=twins)
            )
            is None
        )

    def test_heuristics_alone_never_count(self):
        # A bonus disc of long features looks like a film to the heuristics.
        analysis = _analysis(ContentType.MOVIE, "GOT BONUS", confidence=0.95)
        assert box_sets.not_part_reason(_got(), analysis) is None

    def test_discdb_naming_another_title(self):
        discdb = DiscDbSignal(
            content_type=ContentType.TV, confidence=0.95, matched_title="The Wire", tmdb_id=1438
        )
        assert box_sets.not_part_reason(_got(), _analysis(discdb=discdb)) == (
            'TheDiscDB knows this disc as "The Wire"'
        )

    def test_discdb_naming_the_show_outvotes_a_strong_label(self):
        discdb = DiscDbSignal(
            content_type=ContentType.TV, confidence=0.95, matched_title="Game of Thrones"
        )
        signal = _popular(1396, "Breaking Bad")
        analysis = _analysis(
            name="Breaking Bad", tmdb_id=1396, confidence=0.9, signal=signal, discdb=discdb
        )
        assert box_sets.not_part_reason(_got(), analysis) is None

    def test_weak_discdb_is_ignored(self):
        discdb = DiscDbSignal(content_type=ContentType.TV, confidence=0.6, matched_title="The Wire")
        assert box_sets.not_part_reason(_got(), _analysis(discdb=discdb)) is None

    def test_disc_network_naming_another_title(self):
        analysis = _analysis(
            name="The Wire", tmdb_id=1438, confidence=0.99, source="fingerprint_network"
        )
        assert "disc network" in box_sets.not_part_reason(_got(), analysis)

    def test_the_set_s_own_show_is_never_other(self):
        signal = _popular(GOT, "Game of Thrones")
        analysis = _analysis(name="Game of Thrones", tmdb_id=GOT, confidence=0.95, signal=signal)
        assert box_sets.not_part_reason(_got(), analysis) is None


# --- films --------------------------------------------------------------------------

PARTS = [
    {"tmdb_id": 671, "title": "Philosopher's Stone", "year": 2001, "runtime": 152},
    {"tmdb_id": 672, "title": "Chamber of Secrets", "year": 2002, "runtime": 161},
    {"tmdb_id": 673, "title": "Prisoner of Azkaban", "year": 2004, "runtime": 141},
    {"tmdb_id": 674, "title": "Goblet of Fire", "year": 2005, "runtime": 157},
]


class TestMoviePick:
    def test_prefers_a_candidate_in_the_set_not_yet_in_the_library(self):
        signal = _popular(
            671,
            "Philosopher's Stone",
            ContentType.MOVIE,
            ambiguous_identity=True,
            all_candidates=[{"tmdb_id": 671}, {"tmdb_id": 999}, {"tmdb_id": 672}],
        )
        analysis = _analysis(ContentType.MOVIE, "Harry Potter", tmdb_id=None, signal=signal)
        pick = box_sets.pick_movie(PARTS, {671}, analysis, 9000)
        assert (pick.tmdb_id, pick.why) == (672, "candidate")

    def test_takes_a_candidate_in_the_library_when_it_is_the_only_one(self):
        analysis = _analysis(ContentType.MOVIE, "x", tmdb_id=671, unconfirmed=True)
        assert box_sets.pick_movie(PARTS, {671}, analysis, 9000).tmdb_id == 671

    def test_runtime_picks_the_one_missing_film_that_fits(self):
        analysis = _analysis(ContentType.UNKNOWN, None)
        # 141 min fits Azkaban (141) only among the missing ones once 671/674 are in.
        pick = box_sets.pick_movie(PARTS, {671, 672, 674}, analysis, 141 * 60)
        assert (pick.tmdb_id, pick.why) == (673, "runtime")

    def test_runtime_declines_when_several_fit(self):
        analysis = _analysis(ContentType.MOVIE, None)
        assert box_sets.pick_movie(PARTS, set(), analysis, 155 * 60) is None

    def test_runtime_is_not_used_for_a_tv_disc(self):
        analysis = _analysis(ContentType.TV, None)
        assert box_sets.pick_movie(PARTS, {671, 672, 674}, analysis, 141 * 60) is None

    def test_unsure_means_identity_not_feature(self):
        sure = _analysis(ContentType.MOVIE, "Inception", tmdb_id=27205, confidence=0.9)
        assert box_sets.identity_unsure(sure) is False
        alt_cuts = _analysis(ContentType.MOVIE, "Inception", tmdb_id=27205, needs_review=True)
        alt_cuts.is_ambiguous_movie = True
        assert box_sets.identity_unsure(alt_cuts) is False
        assert box_sets.identity_unsure(_analysis(ContentType.MOVIE, "x", tmdb_id=None)) is True
        assert box_sets.identity_unsure(
            _analysis(ContentType.MOVIE, "x", tmdb_id=1, unconfirmed=True)
        )

    def test_runtime_allowance(self):
        assert box_sets.runtime_fits(130 * 60, 140)  # 10 short
        assert not box_sets.runtime_fits(129 * 60, 140)
        assert box_sets.runtime_fits(185 * 60, 140)  # extended cut
        assert not box_sets.runtime_fits(186 * 60, 140)
        assert not box_sets.runtime_fits(140 * 60, None)


# --- progress against a temp-dir library -------------------------------------------


class StubRosters:
    """TMDB stand-in: GoT with three seasons of 4, 3 and 2 aired episodes."""

    COUNTS = {1: 4, 2: 3, 3: 2}

    def __init__(self):
        self.calls = []

    def show(self, tmdb_id):
        return self.details()

    @classmethod
    def details(cls):
        return {
            "seasons": [
                {"season_number": s, "episode_count": n, "air_date": "2011-04-17"}
                for s, n in cls.COUNTS.items()
            ],
            "last_episode_to_air": {"season_number": 3, "episode_number": 2},
        }

    def season(self, tmdb_id, season):
        self.calls.append(season)
        return [
            {"episode_number": e, "name": f"Episode {e}", "air_date": "2011-05-01"}
            for e in range(1, self.COUNTS[season] + 1)
        ]


def _library(root, folder, codes):
    show = root / folder
    for code in codes:
        season = int(code[1:3])
        path = show / f"Season {season:02d}" / f"Game of Thrones - {code}.mkv"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"")
    return root


class TestTvProgress:
    def test_per_season_counts_discs_pending_and_next(self, tmp_path):
        root = _library(
            tmp_path,
            "Game of Thrones (2011) {tmdb-1399}",
            ["S01E01", "S01E02", "S01E03", "S01E04", "S02E01"],
        )
        box_set = _got(season_first=1, season_last=3)
        scan = box_sets.find_show_scan(root, box_set)
        discs = [_disc(20, 2, 1, outcome="review", episodes=[1, 2])]
        progress = box_sets.build_tv_progress(
            box_set, scan, StubRosters.details(), StubRosters(), {}, discs, TODAY
        )
        by = {s.season_number: s for s in progress.seasons}
        assert [s.status for s in progress.seasons] == ["complete", "gaps", "not_started"]
        assert (progress.in_library, progress.aired) == (5, 9)
        assert by[2].pending == [2]
        assert [m.episode_number for m in by[2].missing] == [2, 3]
        assert [d.job_id for d in by[2].discs] == [20]
        assert progress.upcoming == (2, 2)
        assert progress.complete is False
        assert progress.folder == "Game of Thrones (2011) {tmdb-1399}"

    def test_complete_when_every_aired_episode_is_in(self, tmp_path):
        codes = [
            f"S{s:02d}E{e:02d}" for s, n in StubRosters.COUNTS.items() for e in range(1, n + 1)
        ]
        root = _library(tmp_path, "Game of Thrones", codes)  # matched by name: no tag
        box_set = _got(season_first=1, season_last=3)
        scan = box_sets.find_show_scan(root, box_set)
        progress = box_sets.build_tv_progress(
            box_set, scan, StubRosters.details(), StubRosters(), {}, [], TODAY
        )
        assert progress.complete is True
        assert progress.upcoming is None
        assert (progress.in_library, progress.aired) == (9, 9)

    def test_nothing_in_the_library_yet(self, tmp_path):
        box_set = _got(season_first=2, season_last=3)
        assert box_sets.find_show_scan(tmp_path, box_set) is None
        progress = box_sets.build_tv_progress(
            box_set, None, StubRosters.details(), StubRosters(), {}, [], TODAY
        )
        assert [s.season_number for s in progress.seasons] == [2, 3]
        assert progress.upcoming == (2, 1)
        assert progress.in_library == 0

    def test_without_tmdb_lists_what_is_present(self, tmp_path):
        root = _library(tmp_path, "Game of Thrones (2011) {tmdb-1399}", ["S01E01"])
        box_set = _got(season_first=1, season_last=2)
        scan = box_sets.find_show_scan(root, box_set)
        progress = box_sets.build_tv_progress(box_set, scan, None, None, {}, [], TODAY)
        assert progress.reason == "Couldn't load the show from TMDB"
        assert [s.status for s in progress.seasons] == ["unchecked", "unchecked"]
        assert progress.seasons[0].in_library == 1
        assert progress.complete is False
        assert progress.upcoming == (1, 1)

    def test_another_show_s_folder_is_not_read(self, tmp_path):
        _library(tmp_path, "Breaking Bad (2008) {tmdb-1396}", ["S01E01"])
        _library(tmp_path, "Game of Thrones (2019)", ["S01E01"])  # a same-name show, other year
        assert box_sets.find_show_scan(tmp_path, _got()) is None


class TestMovieProgress:
    def test_library_by_tag_or_title_and_year(self, tmp_path):
        (tmp_path / "Philosopher's Stone (2001)").mkdir()
        (tmp_path / "Whatever {tmdb-672}").mkdir()
        (tmp_path / "Prisoner of Azkaban (1999)").mkdir()  # wrong year
        (tmp_path / "Goblet of Fire (2005).mkv").write_bytes(b"")
        found = box_sets.movies_in_library(tmp_path, PARTS)
        assert found == {
            671: "Philosopher's Stone (2001)",
            672: "Whatever {tmdb-672}",
            674: "Goblet of Fire (2005).mkv",
        }

    def test_parts_jobs_and_complete(self):
        discs = [SetDisc(30, "HP3", None, 1, 673, "review")]
        progress = box_sets.build_movie_progress(
            PARTS, {671: "HP1"}, {672: (12, True), 673: (13, False)}, discs
        )
        parts = {p.tmdb_id: p for p in progress.parts}
        assert parts[671].in_library and parts[671].library_name == "HP1"
        assert parts[672].in_library and parts[672].added_by_job == 12
        assert not parts[673].in_library  # its job's files are gone
        assert [d.job_id for d in parts[673].discs] == [30]
        assert (progress.in_library, progress.complete) == (2, False)
        done = box_sets.build_movie_progress(PARTS[:1], {671: "HP1"}, {}, [])
        assert done.complete is True


# --- the identify_disc hook --------------------------------------------------------------


async def _start(**kwargs) -> BoxSet:
    values = dict(
        kind="tv", name="Game of Thrones", tmdb_id=GOT, year=2011, season_first=1, season_last=8
    )
    values.update(kwargs)
    async with _unit_session_factory() as session:
        box_set = BoxSet(**values)
        session.add(box_set)
        await session.commit()
        await session.refresh(box_set)
        return box_set


async def _ripped_under(box_set, season, disc_number):
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id="E:",
            volume_label=f"OLD_{season}_{disc_number}",
            state=JobState.COMPLETED,
            content_type=ContentType.TV,
            tmdb_id=box_set.tmdb_id,
            detected_season=season,
            disc_number=disc_number,
            box_set_id=box_set.id,
        )
        session.add(job)
        await session.commit()


@pytest.fixture
def no_library(monkeypatch):
    """Progress without a library or TMDB: every season unknown, so 'next' follows the discs."""

    import app.services.config_service as config_service

    # A detached default config: the real get_config would commit a fresh row
    # on the shared in-memory connection in the middle of identify_disc.
    async def fake_config():
        config = config_service._make_default_config()
        config.library_tv_path = ""
        config.library_movies_path = ""
        config.tmdb_api_key = ""
        return config

    monkeypatch.setattr(config_service, "get_config", fake_config)
    # A set's film has a TMDB id; its year must not be looked up on TMDB.
    monkeypatch.setattr(idc, "_resolve_movie_year", lambda *a, **k: None)


@pytest.mark.unit
class TestIdentifyHook:
    async def test_no_active_set_changes_nothing(self, gate_env):  # noqa: F811
        job_id = await _seed_identifying_job("EUREKA_S2D1")
        analysis = _analysis(name="Eureka", tmdb_id=4620, season=2, confidence=0.85)
        coord = _bare_coord(analysis, _GATE_TITLES, "EUREKA_S2D1")
        await coord.identify_disc(job_id)
        job = await _reload_job(job_id)
        assert (job.box_set_id, job.box_set_json) == (None, None)
        assert job.classification_source == "heuristic"
        assert job.detected_title == "Eureka"

    async def test_generic_disc_takes_the_show_and_next_season(self, gate_env, no_library):  # noqa: F811
        box_set = await _start()
        await _ripped_under(box_set, 2, 2)
        job_id = await _seed_identifying_job("DISC_VIDEO")
        analysis = _analysis(name="Disc Video", tmdb_id=None, season=None)
        coord = _bare_coord(analysis, _GATE_TITLES, "DISC_VIDEO")

        await coord.identify_disc(job_id)

        job = await _reload_job(job_id)
        assert job.detected_title == "Game of Thrones"
        assert job.tmdb_id == GOT
        assert job.content_type == ContentType.TV
        assert job.detected_season == 2
        assert job.disc_number == 3
        assert job.classification_source == "box_set"
        assert job.box_set_id == box_set.id
        note = json.loads(job.box_set_json)
        assert note["outcome"] == "applied"
        assert note["season_source"] == "next"
        # It rips on the set's identity: no name or season question.
        assert job.state == JobState.RIPPING
        assert job.identity_prompt_json is None

    async def test_the_label_s_season_and_disc_win(self, gate_env, no_library):  # noqa: F811
        box_set = await _start()
        await _ripped_under(box_set, 2, 2)
        job_id = await _seed_identifying_job("GOT_S5_D1")
        analysis = _analysis(name="Got", tmdb_id=None, season=5)
        coord = _bare_coord(analysis, _GATE_TITLES, "GOT_S5_D1")

        await coord.identify_disc(job_id)

        job = await _reload_job(job_id)
        assert (job.detected_season, job.disc_number) == (5, 1)
        assert json.loads(job.box_set_json)["season_source"] == "label"

    async def test_clearly_another_show_keeps_its_identification(self, gate_env, no_library):  # noqa: F811
        box_set = await _start()
        job_id = await _seed_identifying_job("BREAKING_BAD_S1D1")
        signal = _popular(1396, "Breaking Bad")
        analysis = _analysis(
            name="Breaking Bad", tmdb_id=1396, season=1, confidence=0.9, signal=signal
        )
        coord = _bare_coord(analysis, _GATE_TITLES, "BREAKING_BAD_S1D1")

        await coord.identify_disc(job_id)

        job = await _reload_job(job_id)
        assert job.detected_title == "Breaking Bad"
        assert job.tmdb_id == 1396
        assert job.box_set_id is None
        note = json.loads(job.box_set_json)
        assert note["outcome"] == "not_part"
        assert note["set_id"] == box_set.id
        assert "Breaking Bad" in note["reason"]

    async def test_already_named_disc_is_only_linked(self, gate_env, no_library):  # noqa: F811
        box_set = await _start()
        job_id = await _seed_identifying_job("GAME_OF_THRONES_S3_D2")
        signal = _popular(GOT, "Game of Thrones")
        analysis = _analysis(
            name="Game of Thrones",
            tmdb_id=GOT,
            season=3,
            confidence=0.95,
            signal=signal,
            source="tmdb+heuristic",
        )
        coord = _bare_coord(analysis, _GATE_TITLES, "GAME_OF_THRONES_S3_D2")

        await coord.identify_disc(job_id)

        job = await _reload_job(job_id)
        assert job.classification_source == "tmdb+heuristic"  # provenance kept
        assert (job.detected_season, job.disc_number) == (3, 2)
        assert job.box_set_id == box_set.id
        assert json.loads(job.box_set_json)["outcome"] == "linked"

    async def test_movie_set_links_a_member_and_leaves_an_outsider(self, gate_env, no_library):  # noqa: F811
        await _start(
            kind="movie",
            name="Harry Potter Collection",
            tmdb_id=1241,
            season_first=None,
            season_last=None,
            movies_json=json.dumps(PARTS),
        )
        member_id = await _seed_identifying_job("HARRY_POTTER_2")
        member = _analysis(
            ContentType.MOVIE,
            "Chamber of Secrets",
            tmdb_id=672,
            confidence=0.9,
            signal=_popular(672, "Chamber of Secrets", ContentType.MOVIE),
        )
        await _bare_coord(member, _GATE_TITLES, "HARRY_POTTER_2").identify_disc(member_id)
        job = await _reload_job(member_id)
        assert job.box_set_id is not None
        assert json.loads(job.box_set_json)["outcome"] == "linked"
        assert job.tmdb_id == 672

        outsider_id = await _seed_identifying_job("INCEPTION")
        outsider = _analysis(
            ContentType.MOVIE,
            "Inception",
            tmdb_id=27205,
            confidence=0.9,
            signal=_popular(27205, "Inception", ContentType.MOVIE),
        )
        await _bare_coord(outsider, _GATE_TITLES, "INCEPTION").identify_disc(outsider_id)
        job = await _reload_job(outsider_id)
        assert (job.box_set_id, job.box_set_json, job.tmdb_id) == (None, None, 27205)

    async def test_movie_set_names_an_unknown_disc_by_runtime(self, gate_env, no_library):  # noqa: F811
        await _start(
            kind="movie",
            name="Harry Potter Collection",
            tmdb_id=1241,
            season_first=None,
            season_last=None,
            movies_json=json.dumps(PARTS[2:3]),  # only Azkaban (141 min)
        )
        job_id = await _seed_identifying_job("BDROM")
        titles = [
            TitleInfo(
                index=0, duration_seconds=142 * 60, size_bytes=30_000_000_000, chapter_count=20
            )
        ]
        analysis = _analysis(ContentType.UNKNOWN, None, titles=titles, needs_review=True)
        await _bare_coord(analysis, titles, "BDROM").identify_disc(job_id)
        job = await _reload_job(job_id)
        assert (job.tmdb_id, job.detected_title, job.content_type) == (
            673,
            "Prisoner of Azkaban",
            ContentType.MOVIE,
        )
        assert job.classification_source == "box_set"
        assert json.loads(job.box_set_json)["picked_by"] == "runtime"
        # Named from its length alone: it rips without a question, but under a
        # reidentify prompt that ends in review before anything is added.
        assert job.state == JobState.RIPPING
        prompt = json.loads(job.identity_prompt_json)
        assert prompt == {"kind": "reidentify", "reason": box_sets.RUNTIME_PICK_REASON}

    async def test_movie_set_candidate_pick_rips_without_a_prompt(self, gate_env, no_library):  # noqa: F811
        await _start(
            kind="movie",
            name="Harry Potter Collection",
            tmdb_id=1241,
            season_first=None,
            season_last=None,
            movies_json=json.dumps(PARTS),
        )
        job_id = await _seed_identifying_job("HP_3")
        signal = _popular(999, "Some Other Film", ContentType.MOVIE)
        signal.all_candidates = [{"tmdb_id": 999}, {"tmdb_id": 673}]
        analysis = _analysis(
            ContentType.MOVIE, "Hp 3", tmdb_id=999, unconfirmed=True, signal=signal
        )
        await _bare_coord(analysis, _GATE_TITLES, "HP_3").identify_disc(job_id)
        job = await _reload_job(job_id)
        assert job.tmdb_id == 673
        assert json.loads(job.box_set_json)["picked_by"] == "candidate"
        assert job.state == JobState.RIPPING
        assert job.identity_prompt_json is None

    async def test_a_problem_in_the_hook_never_fails_identification(
        self,
        gate_env,  # noqa: F811
        monkeypatch,
    ):
        await _start()

        async def broken(*a, **k):
            raise RuntimeError("library on fire")

        monkeypatch.setattr(box_sets, "tv_progress", broken)
        job_id = await _seed_identifying_job("DISC_VIDEO")
        analysis = _analysis(name="Disc Video", tmdb_id=None, season=None)
        await _bare_coord(analysis, _GATE_TITLES, "DISC_VIDEO").identify_disc(job_id)
        job = await _reload_job(job_id)
        assert job.state != JobState.FAILED
        assert job.box_set_id is None
        assert idc  # the coordinator module under test


@pytest.mark.unit
class TestRipOnlyMissingWithASet:
    async def test_set_prefilled_disc_still_skips_what_the_library_has(
        self,
        gate_env,  # noqa: F811
        monkeypatch,
    ):
        """The set's identity is applied before the pre-rip skips, so
        rip_only_missing weighs the disc as the set's show, TheDiscDB included."""
        import app.services.config_service as config_service
        import app.services.library_presence as library_presence
        from app.models.disc_job import TitleState

        async def fake_config():
            config = config_service._make_default_config()
            config.library_tv_path = ""
            config.library_movies_path = ""
            config.tmdb_api_key = ""
            config.rip_only_missing = True
            return config

        monkeypatch.setattr(config_service, "get_config", fake_config)
        seen: list[tuple] = []

        async def fake_find(session, job, titles, *, mappings=None, cfg=None, use_discdb=True):
            seen.append((job.tmdb_id, job.detected_season, use_discdb))
            return {
                2: library_presence.InLibrary(
                    reason="Already in the library",
                    evidence="discdb",
                    episode="S02E01",
                    library_path="/tv/Game of Thrones/Season 02/e01.mkv",
                    job_id=None,
                )
            }

        monkeypatch.setattr(library_presence, "find_already_in_library", fake_find)
        box_set = await _start()
        await _ripped_under(box_set, 2, 2)
        job_id = await _seed_identifying_job("DISC_VIDEO")
        analysis = _analysis(name="Disc Video", tmdb_id=None, season=None)
        await _bare_coord(analysis, _GATE_TITLES, "DISC_VIDEO").identify_disc(job_id)

        assert seen == [(GOT, 2, True)]
        job = await _reload_job(job_id)
        assert job.state == JobState.RIPPING
        assert job.classification_source == "box_set"
        skipped = {t.title_index: t.state for t in await _job_titles(job_id)}
        assert skipped[2] == TitleState.SKIPPED


@pytest.mark.unit
class TestRuntimePickWaitsForReview:
    async def test_runtime_named_film_rips_then_parks_in_review(
        self,
        tmp_path,
        monkeypatch,
        no_library,
    ):
        """Identify, rip and the rip-end step with nobody answering: a film the
        set named from its length alone ends in review and is never organized."""
        import importlib
        from unittest.mock import AsyncMock, Mock

        import app.core.discdb_exporter as exporter_mod
        import app.core.organizer as organizer_mod
        import app.core.sentinel as sentinel_mod
        import app.core.snapshot as snapshot_mod
        from app.core.extractor import RipResult
        from app.services.job_manager import job_manager

        jm_mod = importlib.import_module("app.services.job_manager")
        coord = job_manager._identification

        monkeypatch.setattr(idc, "async_session", _unit_session_factory)
        monkeypatch.setattr(snapshot_mod, "save_snapshot", lambda *a, **k: None)
        monkeypatch.setattr(idc, "_resolve_year", lambda *a, **k: None)

        async def _noop(*a, **k):
            return None

        monkeypatch.setattr(idc.ws_manager, "broadcast_job_update", _noop)
        monkeypatch.setattr(idc.ws_manager, "broadcast_titles_discovered", _noop)
        monkeypatch.setattr(idc.ws_manager, "broadcast_title_update", _noop)

        organize = Mock(side_effect=AssertionError("organized without review"))
        monkeypatch.setattr(jm_mod, "organize_movie", organize)
        monkeypatch.setattr(organizer_mod, "organize_movie", organize)

        titles = [
            TitleInfo(
                index=0, duration_seconds=142 * 60, size_bytes=30_000_000_000, chapter_count=20
            )
        ]
        monkeypatch.setattr(
            coord._extractor, "scan_disc", AsyncMock(return_value=(titles, "BDROM"))
        )
        analysis = _analysis(ContentType.UNKNOWN, None, titles=titles, needs_review=True)
        monkeypatch.setattr(coord, "_run_classification", AsyncMock(return_value=analysis))

        monkeypatch.setattr(sentinel_mod, "eject_disc", lambda drive_id: None)
        monkeypatch.setattr(exporter_mod, "get_makemkv_log_dir", lambda job_id: tmp_path)
        monkeypatch.setattr(jm_mod.state_machine, "_on_terminal_callbacks", [])
        monkeypatch.setattr(job_manager, "_backfill_unmatched_titles", AsyncMock())

        staging = tmp_path / "staging"
        staging.mkdir()

        async def fake_rip(*args, **kwargs):
            (staging / "disc_t00.mkv").write_bytes(b"data")
            return RipResult(success=True, output_files=[])

        monkeypatch.setattr(job_manager._extractor, "rip_titles", AsyncMock(side_effect=fake_rip))

        await _start(
            kind="movie",
            name="Harry Potter Collection",
            tmdb_id=1241,
            season_first=None,
            season_last=None,
            movies_json=json.dumps(PARTS[2:3]),  # only Azkaban (141 min)
        )
        async with _unit_session_factory() as session:
            db_job = DiscJob(
                drive_id="E:",
                volume_label="BDROM",
                state=JobState.IDENTIFYING,
                staging_path=str(staging),
            )
            session.add(db_job)
            await session.commit()
            await session.refresh(db_job)
            job_id = db_job.id

        await coord.identify_disc(job_id)

        job = await _reload_job(job_id)
        assert (job.tmdb_id, job.detected_title) == (673, "Prisoner of Azkaban")
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == box_sets.RUNTIME_PICK_REASON
        assert job.identity_prompt_json is None
        organize.assert_not_called()
        (title,) = await _job_titles(job_id)
        assert title.output_filename == str(staging / "disc_t00.mkv")
        assert title.state.value == "queued"  # parked for review, not matched or added
