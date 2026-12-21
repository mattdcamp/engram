"""Disc numbering: the episode numbers printed on a show's discs, beside the aired ones."""

from __future__ import annotations

from unittest.mock import patch

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.disc_numbering import disc_numbering
from app.database import get_session
from app.main import app
from app.models import AppConfig
from app.models.show_ordering import ShowOrderingPreference
from tests.unit.conftest import _unit_session_factory

SHOW = 688
GROUP_ID = "683bc13fb21389eba37f3ae2"


def _episodes(pairs: list[tuple[int, int]]) -> list[dict]:
    return [
        {"season_number": season, "episode_number": episode, "order": order}
        for order, (season, episode) in enumerate(pairs)
    ]


# The shape of a real box: season 2 as aired, season 3 opening with a special,
# season 4 counting its two-part opener (aired E01 and E02) as one episode.
BOX = {
    "name": "Blu-Ray Order",
    "groups": [
        {"name": "Season 2", "order": 2, "episodes": _episodes([(2, 1), (2, 2), (2, 3)])},
        {"name": "Season 3", "order": 3, "episodes": _episodes([(0, 1), (3, 1), (3, 2), (3, 3)])},
        {"name": "Season 4", "order": 4, "episodes": _episodes([(4, 1), (4, 3), (4, 4)])},
    ],
}
AS_AIRED = {
    "name": "DVD Order",
    "groups": [{"name": "Season 1", "order": 1, "episodes": _episodes([(1, 1), (1, 2)])}],
}


@pytest.fixture
def tmdb():
    """TMDB answers with one disc-order group whose detail is ``state['detail']``."""
    state = {"detail": BOX, "groups": [{"id": GROUP_ID, "type": 3, "episode_count": 10}]}
    with (
        patch(
            "app.core.episode_ordering.tmdb_client.fetch_episode_groups",
            side_effect=lambda _show, _key: state["groups"],
        ),
        patch(
            "app.core.disc_numbering.tmdb_client.fetch_episode_group",
            side_effect=lambda _gid, _key: state["detail"],
        ),
    ):
        yield state


@pytest.mark.unit
class TestDiscNumbering:
    def test_only_episodes_the_discs_number_differently(self, tmdb):
        found = disc_numbering(SHOW, "key")
        assert found is not None
        assert found.label == "Blu-Ray Order"
        assert found.codes == {
            # The special is the disc's first episode; the rest move up one.
            "S00E01": "S03E01",
            "S03E01": "S03E02",
            "S03E02": "S03E03",
            "S03E03": "S03E04",
            # The second half of the opener has no number of its own; the rest move down.
            "S04E03": "S04E02",
            "S04E04": "S04E03",
        }
        assert found.disc_code(3, 2) == "S03E03"
        assert found.disc_code(2, 2) is None
        assert found.disc_code(4, 2) is None

    def test_none_when_the_discs_follow_the_aired_order(self, tmdb):
        tmdb["detail"] = AS_AIRED
        assert disc_numbering(SHOW, "key") is None

    def test_none_without_a_disc_order(self, tmdb):
        tmdb["groups"] = [{"id": "abc", "type": 2, "episode_count": 10}]
        assert disc_numbering(SHOW, "key") is None

    def test_none_without_a_key_or_a_show(self, tmdb):
        assert disc_numbering(SHOW, "") is None
        assert disc_numbering(None, "key") is None

    def test_a_tmdb_failure_is_quiet(self, tmdb):
        tmdb["detail"] = None
        assert disc_numbering(SHOW, "key") is None
        with patch(
            "app.core.episode_ordering.tmdb_client.fetch_episode_groups",
            side_effect=ConnectionError("TMDB is down"),
        ):
            assert disc_numbering(SHOW, "key") is None

    def test_an_unnamed_order_still_has_a_label(self, tmdb):
        tmdb["detail"] = {**BOX, "name": " "}
        found = disc_numbering(SHOW, "key")
        assert found is not None and found.label == "Disc order"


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


@pytest.mark.unit
class TestRoute:
    async def test_lists_the_renumbered_episodes(self, client, tmdb):
        async with _unit_session_factory() as session:
            session.add(AppConfig(tmdb_api_key="test-key"))
            await session.commit()
        body = (await client.get(f"/api/shows/{SHOW}/disc-numbering")).json()
        assert body["available"] is True
        assert body["label"] == "Blu-Ray Order"
        assert body["episodes"]["S03E02"] == "S03E03"
        assert "S02E01" not in body["episodes"]

    async def test_unavailable_when_the_discs_follow_the_aired_order(self, client, tmdb):
        tmdb["detail"] = AS_AIRED
        async with _unit_session_factory() as session:
            session.add(AppConfig(tmdb_api_key="test-key"))
            await session.commit()
        body = (await client.get(f"/api/shows/{SHOW}/disc-numbering")).json()
        assert body == {"tmdb_id": SHOW, "available": False, "label": None, "episodes": {}}

    async def test_unavailable_for_a_show_numbered_by_thetvdb(self, client, tmdb):
        async with _unit_session_factory() as session:
            session.add(AppConfig(tmdb_api_key="test-key"))
            session.add(ShowOrderingPreference(tmdb_id=SHOW, ordering="tvdb"))
            await session.commit()
        body = (await client.get(f"/api/shows/{SHOW}/disc-numbering")).json()
        assert body["available"] is False

    async def test_unavailable_without_a_tmdb_key(self, client, tmdb):
        body = (await client.get(f"/api/shows/{SHOW}/disc-numbering")).json()
        assert body["available"] is False
