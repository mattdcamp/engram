"""Jellyfin collections in order: the plan, the wait for the scan, the pass
against a scripted Jellyfin and Wikidata, and the two triggers. Every HTTP
call is scripted with httpx.MockTransport; nothing reaches a real server."""

import json
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
from httpx import ASGITransport, AsyncClient, MockTransport, Response

from app.api.routes import require_localhost_or_lan
from app.main import app
from app.models.app_config import AppConfig
from app.services import jellyfin_collections as jc
from app.services import jellyfin_service as jf
from tests.unit.conftest import _unit_session_factory

KEY = "0123456789abcdef0123456789abcdef"
URL = "http://jellyfin:8096"

# Star Wars: TMDB id -> (Jellyfin id, release YYYYMMDD, Skywalker saga ordinal)
SAGA = "http://www.wikidata.org/entity/Q22092344"
STAR_WARS = {
    "11": ("sw4", 19770525, 4),
    "1891": ("sw5", 19800520, 5),
    "1893": ("sw1", 19990519, 1),
    "140607": ("sw7", 20151215, 7),
}


def _item(id_, tmdb, release, type_="Movie", have=None, name=None):
    return jc.Item(id=id_, name=name or id_, type=type_, tmdb=tmdb, have=have, release=release)


def _star_wars(have=None):
    items = tuple(_item(j, t, r, have=have) for t, (j, r, _) in STAR_WARS.items())
    return jc.Collection(name="Star Wars Collection", tmdb="10", items=items)


def _saga_ordinals():
    return [jc.Ordinal(t, SAGA, n) for t, (_, _, n) in STAR_WARS.items()]


def _wants(changes):
    return {c.item_id: (c.want, c.source) for c in changes}


# --------------------------------------------------------------------------
# The plan
# --------------------------------------------------------------------------


class TestReleaseNumber:
    def test_date_year_and_nothing(self):
        assert jc.release_number("1977-05-25T00:00:00.0000000Z", 1977) == 19770525
        assert jc.release_number(None, 1977) == 19770000
        assert jc.release_number("", None) is None
        assert jc.release_number("garbage", 0) is None


class TestParseOrdinals:
    def test_keeps_whole_numbers_only(self):
        body = {
            "results": {
                "bindings": [
                    {"tmdb": {"value": "11"}, "series": {"value": SAGA}, "ord": {"value": "4"}},
                    {"tmdb": {"value": "12"}, "series": {"value": SAGA}, "ord": {"value": "4.5"}},
                    {"tmdb": {"value": "13"}, "series": {"value": SAGA}},
                ]
            }
        }
        assert jc.parse_ordinals(body) == [jc.Ordinal("11", SAGA, 4)]
        assert jc.parse_ordinals({"nope": 1}) == []


class TestPlan:
    def test_wikidata_story_order(self):
        changes = jc.plan([_star_wars()], _saga_ordinals(), story={})
        assert _wants(changes) == {
            "sw1": (1, "wikidata"),
            "sw4": (4, "wikidata"),
            "sw5": (5, "wikidata"),
            "sw7": (7, "wikidata"),
        }
        assert [c.item_id for c in changes] == ["sw1", "sw4", "sw5", "sw7"]

    def test_release_order_when_a_movie_is_not_numbered(self):
        ordinals = [o for o in _saga_ordinals() if o.tmdb != "140607"]
        changes = jc.plan([_star_wars()], ordinals, story={})
        assert _wants(changes)["sw4"] == (19770525, "release")
        assert {s for _, s in _wants(changes).values()} == {"release"}

    def test_release_order_when_two_numbers_repeat(self):
        ordinals = [jc.Ordinal(t, SAGA, 1) for t in STAR_WARS]
        assert {s for _, s in _wants(jc.plan([_star_wars()], ordinals, story={})).values()} == {
            "release"
        }

    def test_release_order_when_series_disagree(self):
        other = "http://www.wikidata.org/entity/Q1"
        reversed_ = [jc.Ordinal(t, other, 10 - n) for t, (_, _, n) in STAR_WARS.items()]
        changes = jc.plan([_star_wars()], _saga_ordinals() + reversed_, story={})
        assert {s for _, s in _wants(changes).values()} == {"release"}

    def test_series_that_agree_are_fine(self):
        other = "http://www.wikidata.org/entity/Q1"
        same = [jc.Ordinal(t, other, n * 10) for t, (_, _, n) in STAR_WARS.items()]
        changes = jc.plan([_star_wars()], _saga_ordinals() + same, story={})
        assert {s for _, s in _wants(changes).values()} == {"wikidata"}

    def test_hand_list_beats_wikidata_and_unlisted_keep_dates(self):
        story = {"10": [140607, 11]}
        changes = _wants(jc.plan([_star_wars()], _saga_ordinals(), story=story))
        assert changes["sw7"] == (1, "story list")
        assert changes["sw4"] == (2, "story list")
        assert changes["sw1"] == (19990519, "release")

    def test_a_collection_with_a_show_stays_in_release_order(self):
        col = jc.Collection(
            name="BSG",
            tmdb="",
            items=(
                _item("mini", "", 20031208, type_="Series"),
                _item("razor", "69315", 20071112),
            ),
        )
        assert _wants(jc.plan([col], [jc.Ordinal("69315", SAGA, 1)], story={})) == {
            "mini": (20031208, "release"),
            "razor": (20071112, "release"),
        }

    def test_an_item_in_two_collections_takes_the_story_number(self):
        other = jc.Collection(
            name="AAA Favourites",
            tmdb="",
            items=(_item("sw4", "11", 19770525), _item("x", "999", 20000101)),
        )
        changes = _wants(jc.plan([other, _star_wars()], _saga_ordinals(), story={}))
        assert changes["sw4"] == (4, "wikidata")

    def test_items_already_right_are_not_needed(self):
        changes = jc.plan([_star_wars(have=4)], _saga_ordinals(), story={})
        needed = {c.item_id for c in changes if c.needed}
        assert needed == {"sw1", "sw5", "sw7"}


# --------------------------------------------------------------------------
# Jellyfin, scripted
# --------------------------------------------------------------------------


class FakeJellyfin:
    """Users, one collection, its children, item GET/POST and the scan task."""

    def __init__(self, scan_states=None, have=None):
        self.posts: dict[str, dict] = {}
        self.calls: list[httpx.Request] = []
        self.scan_states = list(scan_states or [("Idle", "2026-12-20T01:00:00Z")])
        self.have = have or {}

    def handler(self, request: httpx.Request) -> Response:
        self.calls.append(request)
        assert request.headers["Authorization"] == f'MediaBrowser Token="{KEY}"'
        path, params = request.url.path, request.url.params
        if path == "/Users":
            return Response(
                200,
                json=[
                    {"Id": "u1", "Policy": {"IsAdministrator": False}},
                    {"Id": "admin", "Policy": {"IsAdministrator": True}},
                ],
            )
        if path == "/ScheduledTasks":
            state, end = (
                self.scan_states.pop(0) if len(self.scan_states) > 1 else self.scan_states[0]
            )
            return Response(
                200,
                json=[
                    {"Key": "Other", "State": "Idle"},
                    {
                        "Key": "RefreshLibrary",
                        "State": state,
                        "LastExecutionResult": {"EndTimeUtc": end},
                    },
                ],
            )
        if path == "/Items" and params.get("IncludeItemTypes") == "BoxSet":
            return Response(
                200,
                json={
                    "Items": [
                        {"Id": "box", "Name": "Star Wars Collection", "ProviderIds": {"Tmdb": "10"}}
                    ]
                },
            )
        if path == "/Items" and params.get("ParentId") == "box":
            return Response(
                200,
                json={
                    "Items": [
                        {
                            "Id": j,
                            "Name": j,
                            "Type": "Movie",
                            "ProviderIds": {"Tmdb": t},
                            "PremiereDate": f"{str(r)[:4]}-{str(r)[4:6]}-{str(r)[6:]}T00:00:00Z",
                            **({"IndexNumber": self.have[j]} if j in self.have else {}),
                        }
                        for t, (j, r, _) in STAR_WARS.items()
                    ]
                },
            )
        if path.startswith("/Users/admin/Items/"):
            item_id = path.rsplit("/", 1)[1]
            return Response(200, json={"Id": item_id, "Name": item_id, "Genres": ["Sci-Fi"]})
        if request.method == "POST" and path == "/Library/Refresh":
            return Response(204)
        if request.method == "POST" and path.startswith("/Items/"):
            self.posts[path.rsplit("/", 1)[1]] = json.loads(request.content)
            return Response(204)
        return Response(404)

    def client(self):
        return httpx.Client(transport=MockTransport(self.handler))

    def jf(self):
        return jc._Jellyfin(self.client(), URL, KEY)


def _wikidata(handler):
    return patch.object(
        jc, "_wikidata_client", lambda: httpx.Client(transport=MockTransport(handler))
    )


def _saga_answer(request: httpx.Request) -> Response:
    assert request.headers["User-Agent"] == jc.WIKIDATA_USER_AGENT
    query = httpx.QueryParams(request.content.decode())["query"]
    assert 'VALUES ?tmdb { "11" "140607" "1891" "1893" }' in query
    return Response(
        200,
        json={
            "results": {
                "bindings": [
                    {"tmdb": {"value": t}, "series": {"value": SAGA}, "ord": {"value": str(n)}}
                    for t, (_, _, n) in STAR_WARS.items()
                ]
            }
        },
    )


class TestOrderPass:
    def test_writes_the_numbers_that_differ_with_the_whole_item(self):
        fake = FakeJellyfin(have={"sw4": 4})
        with _wikidata(_saga_answer):
            result = jc.order_pass(fake.jf())
        assert result.collections == 1
        assert result.updated == 3
        assert {k: v["IndexNumber"] for k, v in fake.posts.items()} == {
            "sw1": 1,
            "sw5": 5,
            "sw7": 7,
        }
        assert fake.posts["sw1"]["Genres"] == ["Sci-Fi"]  # the rest of the item goes back as read

    def test_wikidata_down_changes_nothing(self):
        def down(request):
            raise httpx.ConnectError("refused", request=request)

        fake = FakeJellyfin()
        with _wikidata(down), pytest.raises(jc.WikidataUnavailable):
            jc.order_pass(fake.jf())
        assert fake.posts == {}


class TestWaitForScan:
    def _wait(self, fake, before, max_wait=100.0):
        t = [0.0]
        return jc.wait_for_scan(
            fake.jf(),
            before,
            poll=10.0,
            max_wait=max_wait,
            sleep=lambda s: t.__setitem__(0, t[0] + s),
            clock=lambda: t[0],
        )

    def test_waits_through_the_run_until_a_newer_finish(self):
        fake = FakeJellyfin(
            scan_states=[("Idle", "old"), ("Running", "old"), ("Running", "old"), ("Idle", "new")]
        )
        assert self._wait(fake, "old") is True
        assert len([c for c in fake.calls if c.url.path == "/ScheduledTasks"]) == 4

    def test_gives_up_when_no_scan_finishes(self):
        fake = FakeJellyfin(scan_states=[("Idle", "old")])
        assert self._wait(fake, "old", max_wait=30.0) is False


# --------------------------------------------------------------------------
# Triggers
# --------------------------------------------------------------------------


def _cfg(**over):
    base = {
        "jellyfin_url": URL,
        "jellyfin_api_key": KEY,
        "jellyfin_public_url": "",
        "jellyfin_scan_after_add": True,
        "jellyfin_order_collections": True,
    }
    return SimpleNamespace(**{**base, **over})


class TestEnabled:
    def test_needs_the_setting_and_a_configured_server(self):
        assert jc.enabled(_cfg()) is True
        assert jc.enabled(_cfg(jellyfin_order_collections=False)) is False
        assert jc.enabled(_cfg(jellyfin_order_collections=None)) is False
        assert jc.enabled(_cfg(jellyfin_api_key="")) is False


class TestAfterScan:
    def _scan(self, fake, cfg):
        with (
            patch("app.services.config_service.get_config_sync", return_value=cfg),
            patch.object(jf, "_sync_http_client", fake.client),
            patch.object(jc, "after_scan") as after,
        ):
            ok = jf.request_scan_now()
        return ok, after

    def test_reads_the_scan_task_first_and_queues_a_pass(self):
        fake = FakeJellyfin(scan_states=[("Idle", "2026-12-20T01:00:00Z")])
        ok, after = self._scan(fake, _cfg())
        assert ok is True
        assert [c.url.path for c in fake.calls] == ["/ScheduledTasks", "/Library/Refresh"]
        after.assert_called_once_with("2026-12-20T01:00:00Z")

    def test_off_means_only_the_scan(self):
        fake = FakeJellyfin()
        ok, after = self._scan(fake, _cfg(jellyfin_order_collections=False))
        assert ok is True
        assert [c.url.path for c in fake.calls] == ["/Library/Refresh"]
        after.assert_not_called()


@pytest.fixture
async def client():
    app.dependency_overrides[require_localhost_or_lan] = lambda: None
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.pop(require_localhost_or_lan, None)


async def _seed(tmp_path, **fields) -> None:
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


class TestTurnedOn:
    async def test_off_by_default(self, client, tmp_path):
        await _seed(tmp_path)
        body = (await client.get("/api/config")).json()
        assert body["jellyfin_order_collections"] is False

    async def test_turning_it_on_orders_once_in_the_background(self, client, tmp_path):
        await _seed(tmp_path, jellyfin_url=URL, jellyfin_api_key=KEY)
        with patch.object(jc, "request_now") as now:
            resp = await client.put("/api/config", json={"jellyfin_order_collections": True})
            assert resp.status_code == 200
            now.assert_called_once_with()
            # Saving again with it already on does not start another pass.
            await client.put("/api/config", json={"jellyfin_order_collections": True})
            now.assert_called_once_with()
        body = (await client.get("/api/config")).json()
        assert body["jellyfin_order_collections"] is True
