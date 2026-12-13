"""The real app, in-process, on Postgres. See conftest.py for how to run it.

No lifespan: that would probe for MakeMKV and ffmpeg, start the drive monitor
and reach the network. The scenario runs what startup does to the database
(init_db, twice) and then drives the HTTP API through an ASGI client:
config read and update, the simulation service (database writes and websocket
broadcasts only, no MakeMKV, no files), job lists and detail, the review plan,
rip statistics, preferences, history, stats and the dashboard.

With ``ENGRAM_TEST_SNAPSHOT=path`` it writes every response, with timestamps
blanked, so a run on SQLite and a run on Postgres can be diffed.
"""

import asyncio
import json
import os
import re
from datetime import UTC, datetime, timedelta

import pytest

from tests.postgres.conftest import TARGET_URL

pytestmark = pytest.mark.skipif(
    not TARGET_URL, reason="set ENGRAM_TEST_POSTGRES_URL to a throwaway Postgres database"
)

BIG = 40 * 1024**3
_ISO = re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?")
_SIM_STAMP = re.compile(r"sim(_backup)?_\d{8}_\d{6}")


def _blank(value):
    if isinstance(value, dict):
        return {k: _blank(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_blank(v) for v in value]
    if isinstance(value, str):
        return _SIM_STAMP.sub("sim_X", _ISO.sub("<ts>", value))
    return value


@pytest.fixture
async def fresh_db():
    import sqlalchemy as sa
    from sqlmodel import SQLModel

    import app.database as db_mod
    from app.db_dialect import sync_url

    engine = sa.create_engine(sync_url(db_mod.settings.database_url), poolclass=sa.pool.NullPool)
    with engine.begin() as conn:
        SQLModel.metadata.drop_all(conn)
        conn.execute(sa.text("DROP TABLE IF EXISTS alembic_version"))
    engine.dispose()
    yield db_mod
    await db_mod.engine.dispose()


async def test_app_scenario(fresh_db, monkeypatch, tmp_path):
    import httpx
    from sqlmodel import select

    import app.core.makemkv_registration as reg
    from app.config import settings
    from app.main import app
    from app.models import DiscJob, DiscTitle, JobState, RipSample, TitleState

    db_mod = fresh_db
    monkeypatch.setattr(reg, "write_makemkv_settings", lambda *a, **k: False)
    monkeypatch.setattr(settings, "debug", True)
    monkeypatch.delenv("ENGRAM_HEADLESS", raising=False)
    expected_dialect = "sqlite" if TARGET_URL.startswith("sqlite") else "postgresql"
    assert db_mod.engine.dialect.name == expected_dialect

    await db_mod.init_db()
    await db_mod.init_db()

    snapshot: dict[str, object] = {}
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50000))
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:

        async def call(method, url, **kwargs):
            response = await client.request(method, url, **kwargs)
            assert response.status_code < 400, f"{method} {url}: {response.text[:500]}"
            body = response.json()
            # tmp_path differs per run: replace it so two runs can be diffed.
            text = json.dumps(body)
            for form in {str(tmp_path), str(tmp_path).replace("\\", "/")}:
                text = text.replace(json.dumps(form)[1:-1], "<tmp>")
            snapshot[f"{method} {url}"] = _blank(json.loads(text))
            return body

        config = await call("GET", "/api/config")
        assert "max_concurrent_matches" in config
        await call(
            "PUT",
            "/api/config",
            json={
                "max_concurrent_matches": 3,
                "auto_eject_enabled": False,
                "analyst_movie_dominance_threshold": 0.8,
                "ripping_file_poll_interval": 1.5,
                "timeout_ripping_seconds": 7200,
                "staging_path": str(tmp_path / "staging"),
                "library_tv_path": str(tmp_path / "tv"),
            },
        )
        config = await call("GET", "/api/config")
        assert config["max_concurrent_matches"] == 3
        assert config["auto_eject_enabled"] is False

        movie = await call(
            "POST",
            "/api/simulate/insert-disc",
            json={
                "volume_label": "INCEPTION_2010",
                "content_type": "movie",
                "simulate_ripping": False,
                "drive_id": "E:",
                "titles": [
                    {"duration_seconds": 8880, "file_size_bytes": BIG},
                    {"duration_seconds": 300, "file_size_bytes": 3 * 1024**3},
                ],
            },
        )
        tv = await call(
            "POST",
            "/api/simulate/insert-disc",
            json={
                "volume_label": "ARRESTED_DEVELOPMENT_S1D1",
                "content_type": "movie",
                "simulate_ripping": False,
                "force_review_needed": True,
                "review_reason": "Ambiguous movie: two editions merged without separators",
                "drive_id": "F:",
            },
        )
        movie_id, review_id = movie["job_id"], tv["job_id"]

        # A finished disc for history, written the way the pipeline leaves one.
        async with db_mod.async_session() as session:
            done = DiscJob(
                drive_id="G:",
                volume_label="SEINFELD_S1D1",
                content_type="tv",
                detected_title="Seinfeld",
                detected_season=1,
                state=JobState.COMPLETED,
                total_titles=3,
                completed_at=datetime.now(UTC) - timedelta(hours=2),
            )
            session.add(done)
            await session.flush()
            for i in range(3):
                session.add(
                    DiscTitle(
                        job_id=done.id,
                        title_index=i,
                        duration_seconds=1320 + i,
                        file_size_bytes=BIG + i,
                        state=TitleState.COMPLETED,
                        matched_episode=f"S01E0{i + 1}",
                        match_confidence=0.93,
                        output_filename=f"Seinfeld - S01E0{i + 1}.mkv",
                    )
                )
            for n in range(5):
                session.add(
                    RipSample(job_id=movie_id, elapsed_s=n * 2.0, rip_bps=1e7 + n, progress=n / 5)
                )
            await session.commit()
            done_id = done.id

        # Touch titles out of order: on Postgres an UPDATE moves the row in the heap.
        async with db_mod.async_session() as session:
            titles = (
                (await session.execute(select(DiscTitle).where(DiscTitle.job_id == done_id)))
                .scalars()
                .all()
            )
            for title in titles:
                if title.title_index == 0:
                    title.match_confidence = 0.95
            await session.commit()

        jobs = await call("GET", "/api/jobs")
        assert {j["id"] for j in jobs} >= {movie_id, review_id}
        detail = await call("GET", f"/api/jobs/{movie_id}")
        assert detail["id"] == movie_id
        await call("GET", f"/api/jobs/{review_id}")
        await call("GET", f"/api/jobs/{review_id}/review-plan")
        await call("GET", f"/api/jobs/{movie_id}/stats")
        await call("PUT", f"/api/jobs/{movie_id}/note", json={"note": "läuft auf Postgres"})
        await call("GET", "/api/jobs/history")
        await call("GET", "/api/jobs/stats")
        await call("GET", "/api/dashboard/discs")
        await call("GET", f"/api/history/{done_id}")
        await call("GET", "/api/history/drift")
        await call("GET", "/api/history/spot-checks")
        await call("GET", f"/api/jobs/{done_id}/jellyfin")
        (tmp_path / "tv").mkdir(exist_ok=True)
        gaps = await call("GET", "/api/library/gaps?refresh=true")
        assert isinstance(gaps, dict)
        await call("PUT", "/api/preferences", json={"theme": "dark", "dashboard.cols": 3})
        prefs = await call("GET", "/api/preferences")
        assert prefs["theme"] == "dark"

    # Let the simulation's websocket/subtitle tasks finish or cancel them.
    pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
    for task in pending:
        task.cancel()
    await asyncio.gather(*pending, return_exceptions=True)

    out = os.environ.get("ENGRAM_TEST_SNAPSHOT")
    if out:
        with open(out, "w", encoding="utf-8") as f:
            json.dump(snapshot, f, indent=1, sort_keys=True, ensure_ascii=False)
