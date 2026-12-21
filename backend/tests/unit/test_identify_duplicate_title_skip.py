"""Pre-rip duplicate-title skip, wired through identify_disc.

A Blu-ray title that is a second listing of another title's video is marked
SKIPPED before the rip, in the same state as the short-title skip, so the card
says why and the un-skip still works. The rule itself is covered in
test_duplicate_titles.py; this file pins the wiring, on the real scan of a disc
that lists each of its three episodes twice (titles 1, 2, 4 as playlists and
5, 7, 6 as their bare clips, plus two short extras, 0 and 3).
"""

import json

import pytest

from app.core.discdb_classifier import DiscDbTitleMapping
from app.models import JobState
from app.models.disc_job import ContentType, TitleState
from tests.unit.test_duplicate_titles import _scan, _title
from tests.unit.test_identify_rip_first_gates import (
    _bare_coord,
    _job_titles,
    _make_analysis,
    _reload_job,
    _seed_identifying_job,
    gate_env,  # noqa: F401 (pytest fixture)
)
from tests.unit.test_identify_short_title_skip import short_env  # noqa: F401 (pytest fixture)

_LABEL = "GOTUHD_S1_D1"
_DUPLICATE_OF = {5: 1, 6: 4, 7: 2}


@pytest.fixture
def dup_env(short_env):  # noqa: F811
    """``short_env`` with the setting on and the season's TMDB runtimes (the
    disc's episodes run 55 to 62 min)."""
    short_env.cfg.skip_duplicate_titles = True
    short_env.runtimes.return_value = [62, 56, 58, 56, 55, 53, 58, 59, 57, 53]
    return short_env


async def _identify(*, tmdb_id=1399, mappings=None):
    job_id = await _seed_identifying_job(_LABEL)
    analysis = _make_analysis(ContentType.TV, "Game of Thrones", season=1, tmdb_id=tmdb_id)
    coord = _bare_coord(analysis, _scan("game_of_thrones_s1d1_uhd.txt"), _LABEL)
    if mappings is not None:
        coord._get_discdb_mappings = lambda job_id: mappings
    await coord.identify_disc(job_id)
    return job_id, coord


def _details(title) -> dict:
    return json.loads(title.match_details)


@pytest.mark.unit
class TestDuplicateTitleSkip:
    async def test_second_listings_are_skipped_before_rip(self, dup_env):
        job_id, coord = await _identify()

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        for index, kept in _DUPLICATE_OF.items():
            assert titles[index].state == TitleState.SKIPPED
            assert titles[index].is_selected is False
            details = _details(titles[index])
            assert details["duplicate_of"] == kept
            assert details["auto_skipped"] is True
            assert details["skipped"] is True
        assert _details(titles[5])["reason"] == "Same video as title 1 (00802.mpls)"

        # The episodes themselves rip, once each.
        for index in (1, 2, 4):
            assert titles[index].state == TitleState.PENDING
            assert titles[index].is_selected is True
            assert titles[index].match_details is None
        assert (await _reload_job(job_id)).state == JobState.RIPPING
        coord._run_ripping.assert_awaited_once_with(job_id)

    @pytest.mark.parametrize("setting", [False, None])
    async def test_nothing_is_skipped_as_a_duplicate_with_the_setting_off(self, dup_env, setting):
        """Off is the default, and it is today's behaviour: both listings rip.
        ``None`` is a config that has no such field at all."""
        if setting is None:
            del dup_env.cfg.skip_duplicate_titles
        else:
            dup_env.cfg.skip_duplicate_titles = setting
        job_id, coord = await _identify()

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        for index in (1, 2, 4, 5, 6, 7):
            assert titles[index].state == TitleState.PENDING
            assert titles[index].is_selected is True
        # The short-title skip is its own rule and still runs.
        assert sorted(i for i, t in titles.items() if t.state == TitleState.SKIPPED) == [0, 3]
        coord._run_ripping.assert_awaited_once_with(job_id)

    async def test_short_filter_still_runs_and_ignores_the_duplicates(self, dup_env):
        """The two extras go by the short-title rule, with their own reason, and
        every skip is announced to the dashboard."""
        job_id, _ = await _identify()

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        for index in (0, 3):
            assert titles[index].state == TitleState.SKIPPED
            details = _details(titles[index])
            assert "duplicate_of" not in details
            assert details["reason"].startswith("Short track")
        assert [state for state, _ in dup_env.title_updates] == ["skipped"] * 5

    @pytest.mark.parametrize("policy", ["keep", "ask"])
    async def test_duplicates_are_skipped_whatever_the_extras_policy(self, dup_env, policy):
        """A second copy of an episode is not an extra: only the short-title skip
        waits for ``extras_policy == "skip"``."""
        dup_env.cfg.extras_policy = policy
        job_id, _ = await _identify()

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        skipped = sorted(i for i, t in titles.items() if t.state == TitleState.SKIPPED)
        assert skipped == [5, 6, 7]
        assert all(titles[i].is_selected for i in (0, 1, 2, 3, 4))

    async def test_title_typed_by_thediscdb_is_the_one_kept(self, dup_env):
        """TheDiscDB's assignment is bound to the title its contributor typed,
        here the bare clip, so that listing rips and the playlist is skipped."""
        mappings = [DiscDbTitleMapping(index=5, title_type="Episode", season=1, episode=3)]
        job_id, _ = await _identify(mappings=mappings)

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        assert titles[5].state == TitleState.PENDING
        assert titles[1].state == TitleState.SKIPPED
        assert _details(titles[1])["duplicate_of"] == 5
        assert _details(titles[1])["reason"] == "Same video as title 5 (00047.m2ts)"

    async def test_gate_b_tmdb_lookup_failed_rips_everything(self, dup_env):
        """Gate B (TV detected, TMDB lookup failed) rips permissively by design:
        the pre-rip skips do not run."""
        job_id, coord = await _identify(tmdb_id=None)

        coord._run_ripping.assert_awaited_once_with(job_id)
        titles = await _job_titles(job_id)
        assert all(t.state == TitleState.PENDING and t.is_selected for t in titles)


def _got_s4_disc1():
    """Two episodes, each listed as a playlist and as its bare clip, among short
    extras (upstream #989's scan)."""
    rows = [
        (0, 245, 137465856, 35, "00009.mpls", "18"),
        (1, 3493, 15238545408, 10, "00800.mpls", "45"),
        (2, 1502, 4138297344, 3, "00270.mpls", "69"),
        (3, 3154, 13848606720, 8, "00801.mpls", "74"),
        (4, 259, 145121280, 37, "00053.mpls", "17,18"),
        (5, 222, 460535808, 4, "00020.mpls", "48,49"),
        (6, 3493, 15238545408, 0, "00045.m2ts", "45"),
        (7, 436, 1203787776, 0, "00070.m2ts", "70"),
        (8, 459, 1264023552, 0, "00071.m2ts", "71"),
        (9, 3154, 13848606720, 0, "00074.m2ts", "74"),
        (10, 234, 492699648, 0, "00088.m2ts", "88"),
        (11, 127, 268517376, 0, "00089.m2ts", "89"),
        (12, 155, 328814592, 0, "00090.m2ts", "90"),
        (13, 243, 512385024, 0, "00091.m2ts", "91"),
        (14, 216, 456302592, 0, "00092.m2ts", "92"),
        (15, 148, 311900160, 0, "00093.m2ts", "93"),
        (16, 182, 383250432, 0, "00094.m2ts", "94"),
        (17, 122, 256831488, 0, "00068.m2ts", "68"),
    ]
    return [
        _title(index, source, segments, seconds=seconds, size=size, chapters=chapters)
        for index, seconds, size, chapters, source, segments in rows
    ]


async def _identify_s4(scan):
    label = "GAMEOFTHRONES_S4_DISC1"
    job_id = await _seed_identifying_job(label)
    analysis = _make_analysis(ContentType.TV, "Game of Thrones", season=4, tmdb_id=1399)
    coord = _bare_coord(analysis, scan, label)
    await coord.identify_disc(job_id)
    return job_id


@pytest.mark.unit
class TestDuplicatesStillShapeTheShortFilter:
    """Upstream #989: a skipped duplicate still counts toward the disc's episode
    length. Without it the two episodes left to rip are too few to say how long
    an episode is, the featurettes set the length, and all of them rip."""

    @pytest.fixture
    def s4_env(self, dup_env):
        dup_env.runtimes.return_value = [59, 53, 57, 56, 54, 51, 52, 53, 51, 66]
        return dup_env

    async def test_only_the_two_episodes_rip(self, s4_env):
        job_id = await _identify_s4(_got_s4_disc1())

        rows = await _job_titles(job_id)
        assert sorted(t.title_index for t in rows if t.is_selected) == [1, 3]

    async def test_a_short_duplicate_keeps_its_duplicate_reason(self, s4_env):
        """A featurette listed twice: the bare copy is skipped as a duplicate and
        is also short. The short-track pass must not replace why it was skipped."""
        scan = [*_got_s4_disc1(), _title(18, "00018.m2ts", "18", seconds=245, size=137465856)]
        job_id = await _identify_s4(scan)

        rows = {t.title_index: t for t in await _job_titles(job_id)}
        assert sorted(i for i, t in rows.items() if t.is_selected) == [1, 3]
        dupe = rows[18]
        assert dupe.state == TitleState.SKIPPED
        assert _details(dupe)["duplicate_of"] == 0
        assert _details(dupe)["reason"] == "Same video as title 0 (00009.mpls)"
