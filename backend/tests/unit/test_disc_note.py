"""A note on a disc: written, changed, removed, and shown back."""

from __future__ import annotations

import pytest

from app.models.disc_job import JobState
from tests.unit.test_history_routes import (
    _job,
    client,  # noqa: F401 (pytest fixture)
)


@pytest.mark.asyncio
class TestNote:
    async def test_write_change_and_remove(self, client):  # noqa: F811
        job = await _job(state=JobState.REVIEW_NEEDED)

        saved = await client.put(
            f"/api/jobs/{job.id}/note", json={"note": "  Scratched, skips at 40 min  "}
        )
        assert saved.status_code == 200
        assert saved.json() == {"job_id": job.id, "note": "Scratched, skips at 40 min"}
        # It comes back with the disc, and on its History page.
        assert (await client.get(f"/api/jobs/{job.id}")).json()[
            "note"
        ] == "Scratched, skips at 40 min"
        assert (await client.get(f"/api/history/{job.id}")).json()[
            "note"
        ] == "Scratched, skips at 40 min"

        await client.put(f"/api/jobs/{job.id}/note", json={"note": "Borrowed from Sam"})
        assert (await client.get(f"/api/jobs/{job.id}")).json()["note"] == "Borrowed from Sam"

        cleared = await client.put(f"/api/jobs/{job.id}/note", json={"note": "   "})
        assert cleared.json()["note"] is None
        assert (await client.get(f"/api/jobs/{job.id}")).json()["note"] is None

    async def test_a_finished_disc_can_have_one(self, client):  # noqa: F811
        job = await _job(state=JobState.COMPLETED)
        assert (
            await client.put(f"/api/jobs/{job.id}/note", json={"note": "Disc 2 of 4"})
        ).status_code == 200

    async def test_too_long_or_unknown(self, client):  # noqa: F811
        job = await _job()
        assert (
            await client.put(f"/api/jobs/{job.id}/note", json={"note": "x" * 2001})
        ).status_code == 422
        assert (await client.put("/api/jobs/999/note", json={"note": "x"})).status_code == 404
