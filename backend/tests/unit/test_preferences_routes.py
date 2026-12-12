"""GET/PUT /api/preferences: the v2 interface's server-side preference store."""

import pytest
from httpx import ASGITransport, AsyncClient

from app.main import app


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://localhost") as ac:
        yield ac


async def test_empty_store_reads_as_empty_object(client):
    resp = await client.get("/api/preferences")
    assert resp.status_code == 200
    assert resp.json() == {}


async def test_put_stores_any_json_and_get_returns_it(client):
    body = {
        "settings.last_section": "ai",
        "display.track_details": True,
        "dashboard.filter": {"state": ["ripping", "review"], "limit": 20},
        "count": 3.5,
    }
    resp = await client.put("/api/preferences", json=body)
    assert resp.status_code == 200
    assert resp.json() == body
    assert (await client.get("/api/preferences")).json() == body


async def test_put_merges_only_the_keys_sent(client):
    await client.put("/api/preferences", json={"a": 1, "b": 2})
    resp = await client.put("/api/preferences", json={"b": 3, "c": "new"})
    assert resp.json() == {"a": 1, "b": 3, "c": "new"}


async def test_null_deletes_a_key_and_unknown_null_is_harmless(client):
    await client.put("/api/preferences", json={"a": 1, "b": 2})
    resp = await client.put("/api/preferences", json={"a": None, "never.stored": None})
    assert resp.status_code == 200
    assert resp.json() == {"b": 2}


async def test_empty_put_changes_nothing(client):
    await client.put("/api/preferences", json={"a": [1, 2]})
    resp = await client.put("/api/preferences", json={})
    assert resp.json() == {"a": [1, 2]}


@pytest.mark.parametrize("key", ["", "Upper", "has space", "../etc", "x" * 101])
async def test_bad_key_is_refused_and_nothing_is_written(client, key):
    resp = await client.put("/api/preferences", json={"good": 1, key: 2})
    assert resp.status_code == 422
    assert (await client.get("/api/preferences")).json() == {}


async def test_body_must_be_an_object(client):
    resp = await client.put("/api/preferences", json=["not", "an", "object"])
    assert resp.status_code == 422


async def test_oversized_value_is_refused(client):
    resp = await client.put("/api/preferences", json={"big": "x" * 20_000})
    assert resp.status_code == 422
    assert "too large" in resp.json()["detail"]


async def test_too_many_keys_is_refused(client):
    resp = await client.put("/api/preferences", json={f"k{i}": i for i in range(51)})
    assert resp.status_code == 422
