"""Engram against a real Postgres. Skipped unless ENGRAM_TEST_POSTGRES_URL is set.

    ENGRAM_TEST_POSTGRES_URL=postgresql://engram:pw@127.0.0.1:5433/engram_test \\
        uv run pytest tests/unit/test_postgres_optin.py

Point it at a throwaway database: every test drops and recreates every Engram
table (and alembic_version) in it. Never the production database.

Covers what cannot be checked without a server: the models' DDL is accepted,
every Alembic revision executes, init_db() and the reconcilers work, the ORM
round-trips booleans, big integers, blobs and aware datetimes through asyncpg,
and the SQLite -> Postgres move verifies and leaves sequences usable.
"""

import os
from datetime import UTC, datetime

import pytest
import sqlalchemy as sa
from sqlmodel import Session, SQLModel, select

import app.models  # noqa: F401
from app.db_dialect import async_engine_kwargs, async_url, is_postgres, sync_url
from app.models import AppConfig, DiscJob, DiscTitle
from app.scripts import sqlite_to_postgres as mover

PG_URL = os.environ.get("ENGRAM_TEST_POSTGRES_URL", "")

pytestmark = pytest.mark.skipif(
    not PG_URL, reason="set ENGRAM_TEST_POSTGRES_URL to a throwaway Postgres database"
)

BASELINE = "d9cbecac097c"
BIG = 40 * 1024**3


def _wipe(engine: sa.Engine) -> None:
    with engine.begin() as conn:
        SQLModel.metadata.drop_all(conn)
        conn.execute(sa.text("DROP TABLE IF EXISTS alembic_version"))


@pytest.fixture
def pg():
    assert is_postgres(PG_URL), "ENGRAM_TEST_POSTGRES_URL must be a postgresql:// URL"
    engine = sa.create_engine(sync_url(PG_URL), poolclass=sa.pool.NullPool)
    _wipe(engine)
    yield engine
    _wipe(engine)
    engine.dispose()


def _alembic_config(conn):
    from alembic.config import Config

    cfg = Config(str(mover.ALEMBIC_INI))
    cfg.attributes["connection"] = conn
    cfg.attributes["configure_logger"] = False
    return cfg


def _column_types(engine, table):
    return {c["name"]: c for c in sa.inspect(engine).get_columns(table)}


def test_fresh_schema_create_all_and_stamp(pg):
    with pg.begin() as conn:
        mover.create_schema(conn, SQLModel.metadata)
    with pg.connect() as conn:
        version = conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalar()
    assert version == mover.alembic_head()
    titles = _column_types(pg, "disc_titles")
    assert isinstance(titles["file_size_bytes"]["type"], sa.BigInteger)
    assert isinstance(titles["job_id"]["type"], sa.Integer)
    jobs = _column_types(pg, "disc_jobs")
    assert jobs["created_at"]["type"].timezone is True
    config = _column_types(pg, "app_config")
    assert config["allow_lan_access"]["default"] == "false"
    assert config["watchdog_enabled"]["default"] == "true"


def test_every_revision_runs_from_the_baseline(pg):
    """What startup does on a database that is behind: create_all, then upgrade."""
    from alembic import command

    with pg.begin() as conn:
        SQLModel.metadata.create_all(conn)
        conn.execute(sa.insert(AppConfig.__table__).values(enable_fingerprint_identification=False))
        command.stamp(_alembic_config(conn), BASELINE)
    with pg.begin() as conn:
        command.upgrade(_alembic_config(conn), "head")
    with pg.connect() as conn:
        assert conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalar() == (
            mover.alembic_head()
        )
        # 257485de2655 turned fingerprint identification on with a boolean.
        assert (
            conn.execute(
                sa.text("SELECT enable_fingerprint_identification FROM app_config")
            ).scalar()
            is True
        )


def test_every_revision_runs_on_a_database_missing_its_columns(pg):
    """Each add_column_if_missing must also work when the column really is missing."""
    from alembic import command

    with pg.begin() as conn:
        SQLModel.metadata.create_all(conn)
        conn.execute(sa.text("ALTER TABLE app_config DROP COLUMN backup_before_rip"))
        conn.execute(sa.text("ALTER TABLE app_config DROP COLUMN discord_notify_failed"))
        conn.execute(sa.text("ALTER TABLE disc_titles DROP COLUMN rerip_attempts"))
        conn.execute(sa.text("DROP TABLE fingerprint_retractions"))
        command.stamp(_alembic_config(conn), BASELINE)
    with pg.begin() as conn:
        command.upgrade(_alembic_config(conn), "head")
    config = _column_types(pg, "app_config")
    assert config["backup_before_rip"]["default"] == "false"
    assert config["discord_notify_failed"]["default"] == "true"
    assert "rerip_attempts" in _column_types(pg, "disc_titles")
    assert "queued_at" in _column_types(pg, "fingerprint_retractions")


@pytest.fixture
async def app_on_pg(pg, monkeypatch):
    """app.database pointed at the test Postgres (engine and settings)."""
    from sqlalchemy.ext.asyncio import create_async_engine

    import app.database as db_mod

    url = async_url(PG_URL)
    engine = create_async_engine(url, **async_engine_kwargs(url, db_mod.settings))
    monkeypatch.setattr(db_mod, "engine", engine)
    monkeypatch.setattr(db_mod.settings, "database_url", url)
    monkeypatch.delenv("ENGRAM_HEADLESS", raising=False)
    yield db_mod, engine
    await engine.dispose()


async def test_init_db_twice(app_on_pg, pg):
    db_mod, _ = app_on_pg
    await db_mod.init_db()
    await db_mod.init_db()
    with pg.connect() as conn:
        assert conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalar() == (
            mover.alembic_head()
        )


async def test_reconcilers(app_on_pg, pg):
    db_mod, engine = app_on_pg
    with pg.begin() as conn:
        SQLModel.metadata.create_all(conn)
        conn.execute(sa.insert(AppConfig.__table__).values(makemkv_key="keep-me"))
        conn.execute(sa.text("ALTER TABLE disc_titles DROP COLUMN file_size_bytes"))
        conn.execute(sa.text("ALTER TABLE app_config DROP COLUMN allow_lan_access"))
        conn.execute(sa.text("ALTER TABLE disc_jobs ADD COLUMN obsolete_a INTEGER NOT NULL"))
        conn.execute(sa.text("ALTER TABLE app_config ADD COLUMN obsolete_b TEXT"))

    await db_mod._add_missing_columns()
    await db_mod._drop_extra_columns()
    await db_mod._migrate_app_config(engine)

    titles = _column_types(pg, "disc_titles")
    assert isinstance(titles["file_size_bytes"]["type"], sa.BigInteger)
    assert "obsolete_a" not in _column_types(pg, "disc_jobs")
    with pg.connect() as conn:
        row = conn.execute(sa.text("SELECT makemkv_key, allow_lan_access FROM app_config")).one()
    assert row == ("keep-me", False)


async def test_orm_round_trip_through_asyncpg(app_on_pg):
    from sqlalchemy.ext.asyncio import AsyncSession
    from sqlalchemy.orm import sessionmaker

    db_mod, engine = app_on_pg
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
    factory = sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    when = datetime(2026, 12, 12, 21, 0, 0, 654321, tzinfo=UTC)
    async with factory() as session:
        job = DiscJob(drive_id="E:", volume_label="PG", created_at=when)
        session.add(job)
        await session.flush()
        session.add(
            DiscTitle(
                job_id=job.id,
                title_index=0,
                duration_seconds=2600,
                file_size_bytes=BIG,
                chromaprint_blob=b"\x00\xff" * 100,
                discdb_flagged=True,
            )
        )
        await session.commit()
    async with factory() as session:
        title = (await session.execute(select(DiscTitle))).scalar_one()
        job = (await session.execute(select(DiscJob))).scalar_one()
    assert title.file_size_bytes == BIG
    assert title.chromaprint_blob == b"\x00\xff" * 100
    assert title.discdb_flagged is True
    assert job.created_at == when


def test_data_move_round_trip(tmp_path, pg):
    import hashlib

    from tests.unit.test_sqlite_to_postgres import BIG as SOURCE_BIG
    from tests.unit.test_sqlite_to_postgres import _make_source

    source_path = tmp_path / "engram.db"
    _make_source(source_path, orphan=True)
    before = hashlib.sha256(source_path.read_bytes()).hexdigest()
    source = mover.open_sqlite_readonly(source_path)
    try:
        with pytest.raises(mover.MoveError, match="Nothing was written"):
            mover.move(source, pg)
        assert sa.inspect(pg).get_table_names() == []
        report = mover.move(source, pg, orphans=mover.ORPHANS_FIX, batch_size=5)
        assert report.ok, [t.name for t in report.tables if not t.ok]
        assert all(t.sent.rows > 0 for t in report.tables)
        assert all(t.readback.rows == t.sent.rows for t in report.tables)
        assert "disc_jobs.id" in report.sequences
        with pytest.raises(mover.MoveError, match="already has rows"):
            mover.move(source, pg, orphans=mover.ORPHANS_FIX)
        assert mover.move(source, pg, orphans=mover.ORPHANS_FIX, wipe_target=True).ok
    finally:
        source.dispose()
    assert hashlib.sha256(source_path.read_bytes()).hexdigest() == before

    # Values that SQLite stores loosely arrive typed.
    with Session(pg) as session:
        title = session.exec(select(DiscTitle).order_by(DiscTitle.id)).first()
        assert title.file_size_bytes == SOURCE_BIG
        assert isinstance(title.discdb_flagged, bool)
        job = session.get(DiscJob, 1)
        assert job.created_at == datetime(2026, 12, 1, 20, 15, 30, 123456, tzinfo=UTC)

    # Every serial sequence was moved past the copied ids: a new row in each
    # table with a serial key gets max(id) + 1 instead of a duplicate-key error.
    with pg.begin() as conn:
        for table in SQLModel.metadata.sorted_tables:
            pk = list(table.primary_key.columns)
            if f"{table.name}.{pk[0].name}" not in report.sequences:
                continue
            top = conn.execute(sa.select(sa.func.max(pk[0]))).scalar()
            new_id = conn.execute(
                sa.text(f"SELECT nextval(pg_get_serial_sequence('{table.name}', '{pk[0].name}'))")
            ).scalar()
            assert new_id == top + 1, table.name
    with Session(pg) as session:
        session.add(DiscJob(drive_id="F:"))
        session.commit()


def test_data_move_refuses_a_live_wal(tmp_path, pg):
    from tests.unit.test_sqlite_to_postgres import _make_source

    source_path = tmp_path / "engram.db"
    _make_source(source_path)
    (tmp_path / "engram.db-wal").write_bytes(b"not empty")
    with pytest.raises(mover.MoveError, match="still running"):
        mover.open_sqlite_readonly(source_path)
    code = mover.main(["--sqlite", str(source_path), "--postgres", PG_URL])
    assert code == 1
    assert sa.inspect(pg).get_table_names() == []


def test_data_move_cli(tmp_path, pg, capsys):
    from tests.unit.test_sqlite_to_postgres import _make_source

    source_path = tmp_path / "engram.db"
    _make_source(source_path)
    assert mover.main(["--sqlite", str(source_path), "--postgres", PG_URL]) == 0
    out = capsys.readouterr().out
    assert "RESULT: every table matches" in out
    assert (PG_URL.split("@")[0].split(":")[-1] + "@") not in out  # password hidden
    assert mover.main(["--sqlite", str(source_path), "--postgres", PG_URL]) == 1
    assert "already has rows" in capsys.readouterr().err
