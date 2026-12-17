"""Pre-rip skip of a film's localized versions, wired through identify_disc.

The rule itself is covered in test_alternate_versions.py; this file pins the
wiring, on a scan rebuilt from Engram's stored scan of a 4K Star Wars disc: four
2:04:45 playlists, of which 00800.mpls (title 4) is the original and 00801-00803
(titles 3, 0, 1) the localized versions, plus a short extra (title 2).
"""

import json

import pytest

from app.core.discdb_classifier import DiscDbTitleMapping
from app.models.disc_job import ContentType, TitleState
from tests.unit.test_duplicate_titles import _scan
from tests.unit.test_identify_rip_first_gates import (
    _bare_coord,
    _job_titles,
    _make_analysis,
    _seed_identifying_job,
    gate_env,  # noqa: F401 (pytest fixture)
)
from tests.unit.test_identify_short_title_skip import short_env  # noqa: F401 (pytest fixture)

_LABEL = "A_NEW_HOPE"
_ALTERNATES = (0, 1, 3)
_ORIGINAL = 4


@pytest.fixture
def alt_env(short_env):  # noqa: F811
    """``short_env`` with the setting on."""
    short_env.cfg.skip_alternate_versions = True
    return short_env


async def _identify(*, mappings=None):
    job_id = await _seed_identifying_job(_LABEL)
    analysis = _make_analysis(
        ContentType.MOVIE,
        "Star Wars",
        season=None,
        tmdb_id=11,
        needs_review=True,
        review_reason="Found 4 feature-length titles.",
    )
    analysis.is_ambiguous_movie = True
    coord = _bare_coord(analysis, _scan("star_wars_a_new_hope_uhd.txt"), _LABEL)
    if mappings is not None:
        coord._get_discdb_mappings = lambda job_id: mappings
    await coord.identify_disc(job_id)
    return job_id, coord


def _details(title) -> dict:
    return json.loads(title.match_details)


@pytest.mark.unit
class TestAlternateVersionSkip:
    async def test_localized_versions_are_skipped_and_the_original_rips(self, alt_env):
        job_id, _ = await _identify()

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        for index in _ALTERNATES:
            assert titles[index].state == TitleState.SKIPPED
            assert titles[index].is_selected is False
            details = _details(titles[index])
            assert details["alternate_of"] == _ORIGINAL
            assert details["auto_skipped"] is True
        assert _details(titles[0])["reason"] == (
            "Alternate version of title 4 (00800.mpls), likely localized"
        )
        assert titles[_ORIGINAL].state == TitleState.PENDING
        assert titles[_ORIGINAL].is_selected is True

    @pytest.mark.parametrize("setting", [False, None])
    async def test_every_version_rips_with_the_setting_off(self, alt_env, setting):
        if setting is None:
            del alt_env.cfg.skip_alternate_versions
        else:
            alt_env.cfg.skip_alternate_versions = setting
        job_id, _ = await _identify()

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        for index in (*_ALTERNATES, _ORIGINAL):
            assert titles[index].state == TitleState.PENDING
            assert titles[index].is_selected is True

    async def test_thediscdb_typing_an_alternate_leaves_the_versions_alone(self, alt_env):
        """TheDiscDB's contributor typed 00802.mpls as the feature: its word wins.
        Extras are kept here, so TheDiscDB's own main-feature skip stays out of it."""
        alt_env.cfg.extras_policy = "keep"
        mappings = [DiscDbTitleMapping(index=0, title_type="MainMovie")]
        job_id, _ = await _identify(mappings=mappings)

        titles = {t.title_index: t for t in await _job_titles(job_id)}
        for index in (*_ALTERNATES, _ORIGINAL):
            assert titles[index].state == TitleState.PENDING


async def _identify_scan(titles, label):
    job_id = await _seed_identifying_job(label)
    analysis = _make_analysis(
        ContentType.MOVIE,
        "Star Wars",
        season=None,
        tmdb_id=1891,
        needs_review=True,
        review_reason=f"Found {len(titles)} feature-length titles.",
    )
    analysis.is_ambiguous_movie = True
    await _bare_coord(analysis, titles, label).identify_disc(job_id)
    return {t.title_index: t for t in await _job_titles(job_id)}


@pytest.mark.unit
class TestOnlyAVerdictSkips:
    """A guess (the lowest-numbered playlist) points a reviewer at a track; it
    must never keep the other versions off the disk."""

    @pytest.mark.parametrize("disc", ["the_empire_strikes_back", "the_last_jedi"])
    async def test_a_guessed_original_skips_nothing(self, alt_env, disc):
        from tests.unit.test_version_guess import _titles

        titles = await _identify_scan(_titles(disc), disc.upper())

        assert len(titles) >= 2
        for title in titles.values():
            assert title.state == TitleState.PENDING
            assert title.is_selected is True

    async def test_a_play_order_verdict_skips_the_localized_versions(self, alt_env):
        from tests.unit.test_version_guess import _original, _titles

        scan = _titles("revenge_of_the_sith")
        original = _original(scan)
        titles = await _identify_scan(scan, "REVENGE_OF_THE_SITH")

        assert titles[original].state == TitleState.PENDING
        for index, title in titles.items():
            if index != original:
                assert title.state == TitleState.SKIPPED
                assert _details(title)["alternate_of"] == original
