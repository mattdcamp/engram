"""The original among a film's language versions: verdict, weaker guess, or neither.

Clip maps are the ones Engram scanned from the user's Star Wars 4K discs. On each
the original (English) is 00800.mpls, checked against the opening crawl.

Three of them used to get no role at all: every language is just its own crawl
clip in front of the one film clip, so every version "stands alone" and none is
the odd one out. Revenge of the Sith is still decided by play order. The Empire
Strikes Back and The Last Jedi cannot be decided from the clips, so there the
lowest-numbered playlist is offered as a guess: enough to point a reviewer at a
track, never enough to skip the others before the rip.
"""

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.analyst import TitleInfo, find_alternate_versions, version_verdicts
from app.core.review_plan import build_review_plan
from app.database import get_session
from app.main import app
from app.models import DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from tests.fixtures import review_plan_discs as discs
from tests.unit.conftest import _unit_session_factory

_REST_OF_CLONES = "63,64,66,67,69,70,72,73,75,76,78,79,81,82,84"
_REST_OF_JEDI = "100,103,106,109,113,116,119,122,125,128,131,134,137,140,143,146,149,154,157"
_REST_OF_PHANTOM = "83,75,84,76,85,77,86,78,87,79,88,80,89,81,90,82,91"

# name -> (seconds, {playlist: clips}); 00800 is the original on every one.
DISCS: dict[str, tuple[int, dict[str, str]]] = {
    "a_new_hope": (
        7485,
        {
            "00800": "60,61,62,63,64,65,66",
            "00801": "60,69,62,58,64,59,66",
            "00802": "60,68,62,58,64,59,66",
            "00803": "60,67,62,58,64,59,66",
        },
    ),
    "the_empire_strikes_back": (
        7647,
        {"00800": "59,61", "00801": "58,61", "00802": "57,61", "00803": "55,61"},
    ),
    "return_of_the_jedi": (
        8091,
        {
            "00800": "55,100,57,106,58,113,59,119,65,125,60,131,66,137,61,143,62,149,63,157",
            "00801": f"77,{_REST_OF_JEDI}",
            "00802": f"78,{_REST_OF_JEDI}",
            "00803": f"79,{_REST_OF_JEDI}",
        },
    ),
    "the_phantom_menace": (
        8169,
        {
            "00800": "55,83,56,84,57,85,58,86,59,87,61,88,62,89,63,90,74,91",
            "00801": f"92,{_REST_OF_PHANTOM}",
            "00802": f"93,{_REST_OF_PHANTOM}",
            "00803": f"94,{_REST_OF_PHANTOM}",
        },
    ),
    "attack_of_the_clones": (
        8545,
        {
            "00800": "61,63,65,66,68,69,71,72,74,75,77,78,80,81,83,84",
            "00801": f"58,{_REST_OF_CLONES}",
            "00802": f"59,{_REST_OF_CLONES}",
            "00803": f"60,{_REST_OF_CLONES}",
        },
    ),
    "revenge_of_the_sith": (
        8413,
        {"00800": "55,56", "00801": "57,56", "00802": "58,56", "00803": "59,56"},
    ),
    "rogue_one": (
        8037,
        {
            "00800": "55,56,57,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,94,119",
            "00801": "75,56,57,76,60,77,62,78,64,79,66,80,68,81,70,82,72,83,74,94,119",
            "00802": "84,56,57,85,60,86,62,87,64,88,66,89,68,90,70,91,72,92,74,94,119",
            "00803": "93,56,58,95,60,96,62,97,64,98,66,99,68,100,70,101,72,102,74,120,119",
            "00805": "55,56,57,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,120,119",
            "00806": "75,56,57,76,60,77,62,78,64,79,66,80,68,81,70,82,72,83,74,120,119",
            "00807": "84,56,57,85,60,86,62,87,64,88,66,89,68,90,70,91,72,92,74,120,119",
        },
    ),
    "the_last_jedi": (9115, {"00800": "7,18", "00801": "16,18"}),
}
# Decided from the clips, so the rip-only-the-original setting may act on it.
VERDICT = (
    "a_new_hope",
    "return_of_the_jedi",
    "the_phantom_menace",
    "attack_of_the_clones",
    "revenge_of_the_sith",
    "rogue_one",
)
# Not decidable from the clips: a guess only.
GUESS = ("the_empire_strikes_back", "the_last_jedi")


def _titles(name: str, *, reverse: bool = True) -> list[TitleInfo]:
    """The disc's versions as MakeMKV lists them; title order is not playlist
    order on these discs, so by default the original gets the highest index."""
    seconds, playlists = DISCS[name]
    order = sorted(playlists, reverse=reverse)
    return [
        TitleInfo(
            index=index,
            duration_seconds=seconds,
            size_bytes=60_000_000_000,
            chapter_count=50,
            source_filename=f"{playlist}.mpls",
            segment_map=playlists[playlist],
        )
        for index, playlist in enumerate(order)
    ]


def _original(titles: list[TitleInfo]) -> int:
    return next(t.index for t in titles if t.source_filename == "00800.mpls")


def _others(titles: list[TitleInfo]) -> dict[int, int]:
    original = _original(titles)
    return {t.index: original for t in titles if t.index != original}


@pytest.mark.unit
@pytest.mark.parametrize("name", VERDICT)
def test_the_clips_decide_and_00800_is_the_original(name):
    titles = _titles(name)

    verdict, guess = version_verdicts(titles)

    assert verdict == _others(titles)
    assert guess == {}
    assert find_alternate_versions(titles) == verdict


@pytest.mark.unit
@pytest.mark.parametrize("name", GUESS)
def test_undecidable_versions_get_a_guess_and_no_verdict(name):
    titles = _titles(name)

    verdict, guess = version_verdicts(titles)

    assert verdict == {}
    assert guess == _others(titles)
    # What the rip-only-the-original skip reads: it must never act on a guess.
    assert find_alternate_versions(titles) == {}


@pytest.mark.unit
@pytest.mark.parametrize("name", [*VERDICT, *GUESS])
def test_the_answer_does_not_depend_on_title_order(name):
    forward, backward = _titles(name, reverse=False), _titles(name, reverse=True)

    def by_playlist(titles, found):
        source = {t.index: t.source_filename for t in titles}
        return {source[alt]: source[original] for alt, original in found.items()}

    for one, other in zip(version_verdicts(forward), version_verdicts(backward), strict=True):
        assert by_playlist(forward, one) == by_playlist(backward, other)


def _t(index: int, source: str, clips: str, duration: int = 7485) -> TitleInfo:
    return TitleInfo(
        index=index,
        duration_seconds=duration,
        size_bytes=55_400_000_000,
        chapter_count=50,
        source_filename=source,
        segment_map=clips,
    )


@pytest.mark.unit
class TestNoFalseRoles:
    def test_a_film_with_one_playlist_has_no_role(self):
        titles = [_t(0, "00800.mpls", "55,56"), _t(1, "00010.mpls", "70", duration=133)]
        assert version_verdicts(titles) == ({}, {})

    @pytest.mark.parametrize(
        "clips",
        [
            # Each episode behind a shared intro clip, all in disc order
            ("1,10,11", "1,12,13", "1,14,15"),
            # The same with exactly one in disc order: the Sith pattern, but episodes
            ("1,10,11", "1,13,12", "1,15,14"),
            # Two episodes only
            ("1,10", "1,12"),
        ],
    )
    @pytest.mark.parametrize("seconds", [1320, 2682, 3540])
    def test_episodes_that_share_a_clip_get_neither(self, clips, seconds):
        titles = [
            _t(i, f"{20 + i:05d}.mpls", clip_map, duration=seconds + i)
            for i, clip_map in enumerate(clips)
        ]
        assert version_verdicts(titles) == ({}, {})

    def test_films_of_different_lengths_are_not_versions(self):
        titles = [_t(0, "00800.mpls", "55,56", duration=8413), _t(1, "00801.mpls", "57,56", 8700)]
        assert version_verdicts(titles) == ({}, {})

    def test_films_that_share_no_clip_are_not_versions(self):
        titles = [_t(0, "00800.mpls", "55,56"), _t(1, "00801.mpls", "57,58")]
        assert version_verdicts(titles) == ({}, {})

    def test_a_version_with_no_clip_of_its_own_gives_no_pattern_to_read(self):
        titles = [_t(0, "00800.mpls", "55,56"), _t(1, "00801.mpls", "56,55")]
        assert version_verdicts(titles) == ({}, {})

    def test_bare_clips_are_never_versions(self):
        titles = [_t(0, "00055.m2ts", "55,56"), _t(1, "00057.m2ts", "57,56")]
        assert version_verdicts(titles) == ({}, {})


@pytest.mark.unit
class TestGuessDetails:
    def test_the_guess_is_the_lowest_playlist_not_the_lowest_title(self):
        titles = [
            _t(0, "00803.mpls", "55,61"),
            _t(1, "00801.mpls", "58,61"),
            _t(2, "00800.mpls", "59,61"),
        ]
        assert version_verdicts(titles) == ({}, {0: 2, 1: 2})

    def test_listings_with_the_same_clips_share_the_guessed_role(self):
        titles = [
            _t(0, "00800.mpls", "7,18"),
            _t(1, "00801.mpls", "16,18"),
            _t(2, "00802.mpls", "16,18"),
        ]
        assert version_verdicts(titles) == ({}, {1: 0, 2: 0})

    def test_excluded_titles_take_no_part(self):
        titles = _titles("the_last_jedi")
        assert version_verdicts(titles, exclude={_original(titles)}) == ({}, {})

    def test_play_order_decides_only_when_exactly_one_version_is_in_order(self):
        seconds, _ = DISCS["revenge_of_the_sith"]
        # Two versions in disc order (55,56 and 54,56): back to a guess.
        titles = [
            _t(0, "00800.mpls", "55,56", seconds),
            _t(1, "00801.mpls", "57,56", seconds),
            _t(2, "00802.mpls", "54,56", seconds),
        ]
        assert version_verdicts(titles) == ({}, {1: 0, 2: 0})

    def test_two_stand_alone_versions_among_localized_ones_are_still_only_a_guess(self):
        """Play order is not trusted here: on Return of the Jedi the original
        is the version that does NOT play in disc order."""
        titles = [
            _t(0, "00800.mpls", "60,61,62,63,64,65,66"),
            _t(1, "00801.mpls", "60,70,62,71,64,72,66"),
            _t(2, "00802.mpls", "60,68,62,58,64,59,66"),
            _t(3, "00803.mpls", "60,67,62,58,64,59,66"),
        ]
        assert version_verdicts(titles) == ({}, {1: 0, 2: 0, 3: 0})


# --- The titles API and the review plan -------------------------------------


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


async def _seed(name: str, content_type: ContentType) -> DiscJob:
    seconds, playlists = DISCS[name]
    async with _unit_session_factory() as session:
        job = DiscJob(
            drive_id="/dev/sr0",
            volume_label=name.upper(),
            content_type=content_type,
            state=JobState.REVIEW_NEEDED,
        )
        session.add(job)
        await session.commit()
        await session.refresh(job)
        for index, playlist in enumerate(sorted(playlists, reverse=True)):
            session.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=index,
                    source_filename=f"{playlist}.mpls",
                    segment_map=playlists[playlist],
                    duration_seconds=seconds,
                    file_size_bytes=60_000_000_000,
                    state=TitleState.PENDING,
                )
            )
        await session.commit()
        return job


async def _roles(client, job) -> dict[str, tuple]:
    response = await client.get(f"/api/jobs/{job.id}/titles")
    assert response.status_code == 200
    return {t["source_filename"]: (t["version_role"], t["alternate_of"]) for t in response.json()}


@pytest.mark.unit
async def test_titles_api_marks_a_guess_as_probable(client):
    job = await _seed("the_empire_strikes_back", ContentType.MOVIE)

    assert await _roles(client, job) == {
        "00800.mpls": ("probable_original", None),
        "00801.mpls": ("alternate", 3),
        "00802.mpls": ("alternate", 3),
        "00803.mpls": ("alternate", 3),
    }


@pytest.mark.unit
async def test_titles_api_marks_a_play_order_verdict_as_the_original(client):
    job = await _seed("revenge_of_the_sith", ContentType.MOVIE)

    roles = await _roles(client, job)

    assert roles["00800.mpls"] == ("original", None)
    assert {roles[f"0080{n}.mpls"] for n in (1, 2, 3)} == {("alternate", 3)}


@pytest.mark.unit
async def test_titles_api_never_guesses_on_a_tv_disc(client):
    job = await _seed("the_last_jedi", ContentType.TV)

    assert set((await _roles(client, job)).values()) == {(None, None)}


def _plan(name: str):
    seconds, playlists = DISCS[name]
    titles = [
        discs.title(
            index,
            duration_seconds=seconds,
            source_filename=f"{playlist}.mpls",
            segment_map=playlists[playlist],
        )
        for index, playlist in enumerate(sorted(playlists, reverse=True))
    ]
    plan = build_review_plan(discs.job(), titles, extras_policy="skip")
    return plan, {t.title_index: t for t in plan.tracks}


@pytest.mark.unit
def test_review_suggests_the_guessed_original_and_keeps_the_others_pickable():
    plan, tracks = _plan("the_empire_strikes_back")

    guess = tracks[3]  # 00800.mpls
    assert (guess.group, guess.suggested_action, guess.reason.code) == (
        "features",
        "feature",
        "probable_original",
    )
    assert plan.primary_action.title_id == guess.title_id
    # Not filed under "Alternate versions": it is a guess, so they stay cuts to choose from.
    for index in (0, 1, 2):
        assert (tracks[index].group, tracks[index].reason.code) == ("features", "feature_candidate")


@pytest.mark.unit
def test_review_treats_a_play_order_verdict_like_any_other():
    plan, tracks = _plan("revenge_of_the_sith")

    # The alternates leave the group, so the original is the only feature left.
    assert (tracks[3].group, tracks[3].suggested_action) == ("features", "feature")
    assert plan.primary_action.title_id == tracks[3].title_id
    for index in (0, 1, 2):
        assert (tracks[index].group, tracks[index].reason.code) == (
            "alternates",
            "alternate_version",
        )
