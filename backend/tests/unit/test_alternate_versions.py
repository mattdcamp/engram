"""Telling the original film apart from its localized versions by the clips they play."""

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.analyst import TitleInfo, find_alternate_versions
from app.database import get_session
from app.main import app
from app.models import DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from tests.unit.conftest import _unit_session_factory


def _t(index: int, source: str, clips: str, duration: int = 7485) -> TitleInfo:
    return TitleInfo(
        index=index,
        duration_seconds=duration,
        size_bytes=55_400_000_000,
        chapter_count=50,
        source_filename=source,
        segment_map=clips,
    )


def test_4k_star_wars_original_is_the_odd_one_out():
    # Scanned from the 4K disc: 00800 plays its own clips 61/63/65; the three
    # localized versions share 58 and 59, and each has one clip of its own.
    titles = [
        _t(0, "00802.mpls", "60,68,62,58,64,59,66"),
        _t(1, "00803.mpls", "60,67,62,58,64,59,66"),
        _t(3, "00801.mpls", "60,69,62,58,64,59,66"),
        _t(4, "00800.mpls", "60,61,62,63,64,65,66"),
    ]
    assert find_alternate_versions(titles) == {0: 4, 1: 4, 3: 4}


def test_blu_ray_star_wars_same_pattern():
    titles = [
        _t(1, "00800.mpls", "901,902,903,905,906,908", duration=7484),
        _t(2, "00801.mpls", "909,902,904,905,907,908", duration=7484),
        _t(3, "00802.mpls", "910,902,904,905,907,908", duration=7484),
    ]
    assert find_alternate_versions(titles) == {2: 1, 3: 1}


def test_two_versions_cannot_single_out_the_original():
    titles = [
        _t(0, "00800.mpls", "60,61,62,63"),
        _t(1, "00801.mpls", "60,67,62,58"),
    ]
    assert find_alternate_versions(titles) == {}


def test_episodes_sharing_an_intro_clip_are_not_versions():
    titles = [
        _t(0, "00020.mpls", "1,10,11", duration=2680),
        _t(1, "00021.mpls", "1,12,13", duration=2682),
        _t(2, "00022.mpls", "1,14,15", duration=2684),
    ]
    assert find_alternate_versions(titles) == {}


def test_different_lengths_are_not_versions_of_one_film():
    titles = [
        _t(0, "00800.mpls", "60,61,62,63,64,65,66", duration=7485),
        _t(1, "00801.mpls", "60,69,62,58,64,59,66", duration=7600),
        _t(2, "00802.mpls", "60,68,62,58,64,59,66", duration=7700),
    ]
    assert find_alternate_versions(titles) == {}


def test_bare_clips_and_excluded_titles_take_no_part():
    titles = [
        _t(0, "00802.mpls", "60,68,62,58,64,59,66"),
        _t(1, "00803.mpls", "60,67,62,58,64,59,66"),
        _t(2, "00069.m2ts", "60,69,62,58,64,59,66"),
        _t(4, "00800.mpls", "60,61,62,63,64,65,66"),
    ]
    # Without 00801.mpls only two playlists remain once one is excluded
    assert find_alternate_versions(titles, exclude={1}) == {}
    # The .m2ts never counts as a version, so it gets no role either
    assert find_alternate_versions(titles) == {0: 4, 1: 4}


def test_a_listing_with_the_same_clips_shares_its_versions_role():
    titles = [
        _t(0, "00802.mpls", "60,68,62,58,64,59,66"),
        _t(1, "00803.mpls", "60,67,62,58,64,59,66"),
        _t(2, "00804.mpls", "60,67,62,58,64,59,66"),
        _t(4, "00800.mpls", "60,61,62,63,64,65,66"),
    ]
    assert find_alternate_versions(titles) == {0: 4, 1: 4, 2: 4}


def test_no_verdict_when_two_versions_both_stand_alone():
    titles = [
        _t(0, "00800.mpls", "60,61,62,63,64,65,66"),
        _t(1, "00801.mpls", "60,70,62,71,64,72,66"),
        _t(2, "00802.mpls", "60,68,62,58,64,59,66"),
        _t(3, "00803.mpls", "60,67,62,58,64,59,66"),
    ]
    assert find_alternate_versions(titles) == {}


# Scanned from the Rogue One 4K disc: four languages, each with its own
# title-card clips, crossed with two end-credit clips (94 and 120), so every
# version shares a clip with another and none is the odd one out.
_ROGUE_ONE = [
    (0, "00802.mpls", "84,56,57,85,60,86,62,87,64,88,66,89,68,90,70,91,72,92,74,94,119"),
    (1, "00805.mpls", "55,56,57,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,120,119"),
    (2, "00807.mpls", "84,56,57,85,60,86,62,87,64,88,66,89,68,90,70,91,72,92,74,120,119"),
    (3, "00806.mpls", "75,56,57,76,60,77,62,78,64,79,66,80,68,81,70,82,72,83,74,120,119"),
    (4, "00803.mpls", "93,56,58,95,60,96,62,97,64,98,66,99,68,100,70,101,72,102,74,120,119"),
    (5, "00801.mpls", "75,56,57,76,60,77,62,78,64,79,66,80,68,81,70,82,72,83,74,94,119"),
    (6, "00800.mpls", "55,56,57,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,94,119"),
]


def test_when_none_stands_alone_the_original_plays_in_disc_order():
    titles = [_t(i, src, clips, duration=8037) for i, src, clips in _ROGUE_ONE]
    assert find_alternate_versions(titles) == {0: 6, 1: 6, 2: 6, 3: 6, 4: 6, 5: 6}


def test_play_order_gives_no_verdict_when_no_version_plays_in_order():
    # The same disc without 00800: 00805 jumps back from 120 to 119.
    titles = [_t(i, src, clips, duration=8037) for i, src, clips in _ROGUE_ONE if i != 6]
    assert find_alternate_versions(titles) == {}


def test_play_order_gives_no_verdict_when_two_versions_play_in_order():
    titles = [
        _t(0, "00800.mpls", "1,10,20,11,30,99"),
        _t(1, "00801.mpls", "1,12,20,13,30,98"),
        _t(2, "00802.mpls", "1,10,20,11,30,98"),
        _t(3, "00803.mpls", "1,12,20,13,30,99"),
        _t(4, "00804.mpls", "1,40,20,41,30,99"),
    ]
    # Every version shares a clip with another; none plays strictly in order.
    assert find_alternate_versions(titles) == {}
    in_order = [
        _t(0, "00800.mpls", "1,10,20,21,30,99"),
        _t(1, "00801.mpls", "1,12,20,22,30,98"),
        _t(2, "00802.mpls", "1,10,20,21,30,98"),
        _t(3, "00803.mpls", "1,12,20,22,30,99"),
        _t(4, "00804.mpls", "1,40,20,11,30,99"),
    ]
    # 00800 and 00801 both play in order: no way to tell which is the original.
    assert find_alternate_versions(in_order) == {}


# --- The titles API reports each track's role -------------------------------


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    app.dependency_overrides[get_session] = override_get_session
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()


async def _seed_star_wars() -> DiscJob:
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id="/dev/sr0",
            volume_label="A_NEW_HOPE",
            content_type=ContentType.MOVIE,
            state=JobState.REVIEW_NEEDED,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        for index, source, clips, seconds in [
            (0, "00802.mpls", "60,68,62,58,64,59,66", 7485),
            (1, "00803.mpls", "60,67,62,58,64,59,66", 7485),
            (2, "00010.mpls", "70", 133),
            (3, "00801.mpls", "60,69,62,58,64,59,66", 7485),
            (4, "00800.mpls", "60,61,62,63,64,65,66", 7485),
        ]:
            session.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=index,
                    source_filename=source,
                    segment_map=clips,
                    duration_seconds=seconds,
                    file_size_bytes=55_400_000_000,
                    state=TitleState.PENDING,
                )
            )
        await session.commit()
        return job


@pytest.mark.unit
async def test_titles_api_marks_the_likely_original_and_its_alternates(client):
    job = await _seed_star_wars()
    response = await client.get(f"/api/jobs/{job.id}/titles")
    assert response.status_code == 200
    roles = {t["source_filename"]: (t["version_role"], t["alternate_of"]) for t in response.json()}
    assert roles == {
        "00802.mpls": ("alternate", 4),
        "00803.mpls": ("alternate", 4),
        "00010.mpls": (None, None),
        "00801.mpls": ("alternate", 4),
        "00800.mpls": ("original", None),
    }
