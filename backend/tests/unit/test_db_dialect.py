"""Engine choice by DATABASE_URL: SQLite stays exactly as it was, Postgres is opt-in.

No database server is needed: Postgres engines are built (when asyncpg/psycopg
are installed) but never connected.
"""

import importlib.util
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.exc import OperationalError, ProgrammingError
from sqlmodel import SQLModel

import app.models  # noqa: F401
from app.db_dialect import (
    async_engine_kwargs,
    async_url,
    backend_name,
    is_postgres,
    is_sqlite,
    sync_engine_kwargs,
    sync_url,
)

SETTINGS = SimpleNamespace(
    db_echo=False,
    db_pool_size=20,
    db_max_overflow=80,
    db_pool_timeout=30,
    db_pg_pool_size=10,
    db_pg_max_overflow=20,
)

needs_asyncpg = pytest.mark.skipif(
    importlib.util.find_spec("asyncpg") is None, reason="asyncpg not installed"
)
needs_psycopg = pytest.mark.skipif(
    importlib.util.find_spec("psycopg") is None, reason="psycopg not installed"
)


class TestUrls:
    @pytest.mark.parametrize(
        "url",
        [
            "sqlite+aiosqlite:///./engram.db",
            "sqlite+aiosqlite:////config/.engram/engram.db",
            "sqlite+aiosqlite:///C:\\Users\\me\\.engram\\engram.db",
            "sqlite+aiosqlite:///:memory:",
            "sqlite+aiosqlite:///file:x?mode=memory&cache=shared&uri=true",
        ],
    )
    def test_sqlite_urls_are_handled_exactly_as_before(self, url):
        assert sync_url(url) == url.replace("+aiosqlite", "")
        assert async_url(url) == url
        assert is_sqlite(url) and not is_postgres(url)

    @pytest.mark.parametrize(
        "url",
        [
            "postgresql+asyncpg://engram:pw@db:5432/engram",
            "postgresql://engram:pw@db:5432/engram",
            "postgres://engram:pw@db:5432/engram",
            "postgresql+psycopg://engram:pw@db:5432/engram",
        ],
    )
    def test_postgres_urls(self, url):
        assert is_postgres(url) and not is_sqlite(url)
        assert backend_name(url) == "postgresql"
        assert async_url(url) == "postgresql+asyncpg://engram:pw@db:5432/engram"
        assert sync_url(url) == "postgresql+psycopg://engram:pw@db:5432/engram"

    def test_password_with_special_characters_survives(self):
        url = "postgresql+asyncpg://engram:p%40ss%2Fw%25rd@db/engram"
        assert sync_url(url) == "postgresql+psycopg://engram:p%40ss%2Fw%25rd@db/engram"
        assert sa.engine.make_url(sync_url(url)).password == "p@ss/w%rd"


class TestEngineKwargs:
    def test_sqlite_async_kwargs_are_the_old_ones(self):
        kwargs = async_engine_kwargs("sqlite+aiosqlite:///./engram.db", SETTINGS)
        assert kwargs == {
            "echo": False,
            "future": True,
            "connect_args": {"check_same_thread": False},
            "pool_size": 20,
            "max_overflow": 80,
            "pool_timeout": 30,
        }

    def test_postgres_async_kwargs(self):
        kwargs = async_engine_kwargs("postgresql+asyncpg://u:p@h/d", SETTINGS)
        assert "connect_args" not in kwargs
        assert kwargs["pool_size"] == 10
        assert kwargs["max_overflow"] == 20
        assert kwargs["pool_pre_ping"] is True
        assert kwargs["pool_recycle"] == 1800

    def test_sqlite_sync_kwargs(self):
        file_kwargs = sync_engine_kwargs("sqlite:///./engram.db", SETTINGS)
        assert file_kwargs["connect_args"] == {"check_same_thread": False}
        assert file_kwargs["pool_size"] == 20
        memory_kwargs = sync_engine_kwargs("sqlite:///:memory:", SETTINGS)
        assert "pool_size" not in memory_kwargs

    def test_postgres_sync_kwargs(self):
        kwargs = sync_engine_kwargs("postgresql+psycopg://u:p@h/d", SETTINGS)
        assert "connect_args" not in kwargs
        assert kwargs["pool_size"] == 10

    def test_settings_have_the_postgres_pool_fields(self):
        from app.config import Settings

        fields = Settings.model_fields
        assert fields["db_pg_pool_size"].default == 10
        assert fields["db_pg_max_overflow"].default == 20

    @needs_asyncpg
    def test_asyncpg_engine_accepts_the_kwargs(self):
        from sqlalchemy.ext.asyncio import create_async_engine

        url = "postgresql+asyncpg://u:p@127.0.0.1:1/d"
        engine = create_async_engine(url, **async_engine_kwargs(url, SETTINGS))
        try:
            assert engine.dialect.name == "postgresql"
            assert engine.dialect.driver == "asyncpg"
            assert engine.sync_engine.pool.size() == 10
        finally:
            engine.sync_engine.dispose()

    @needs_psycopg
    def test_psycopg_engine_accepts_the_kwargs(self):
        url = sync_url("postgresql+asyncpg://u:p@127.0.0.1:1/d")
        engine = sa.create_engine(url, **sync_engine_kwargs(url, SETTINGS))
        try:
            assert engine.dialect.driver == "psycopg"
        finally:
            engine.dispose()

    @needs_psycopg
    def test_config_service_builds_a_postgres_sync_engine_without_sqlite_options(self):
        from app.database import set_sqlite_pragma
        from app.services.config_service import _build_sync_engine

        engine = _build_sync_engine("postgresql+psycopg://u:p@127.0.0.1:1/d")
        try:
            assert engine.dialect.name == "postgresql"
            assert not sa.event.contains(engine, "connect", set_sqlite_pragma)
        finally:
            engine.dispose()


class TestDatabaseHelpers:
    def test_app_engine_on_the_default_url_is_sqlite_with_pragmas(self):
        from app.database import engine, set_sqlite_pragma

        assert engine.dialect.name == "sqlite"
        assert sa.event.contains(engine.sync_engine, "connect", set_sqlite_pragma)

    def test_add_column_sql_on_sqlite_is_unchanged(self):
        from app.database import _add_column_sql

        config = SQLModel.metadata.tables["app_config"]
        titles = SQLModel.metadata.tables["disc_titles"]
        lite = sqlite.dialect()
        assert (
            _add_column_sql("app_config", config.c.allow_lan_access, lite)
            == "ALTER TABLE app_config ADD COLUMN allow_lan_access BOOLEAN DEFAULT 0"
        )
        assert (
            _add_column_sql("disc_titles", titles.c.file_size_bytes, lite)
            == "ALTER TABLE disc_titles ADD COLUMN file_size_bytes INTEGER DEFAULT 0"
        )

    def test_add_column_sql_on_postgres(self):
        from app.database import _add_column_sql

        config = SQLModel.metadata.tables["app_config"]
        titles = SQLModel.metadata.tables["disc_titles"]
        jobs = SQLModel.metadata.tables["disc_jobs"]
        pg = postgresql.dialect()
        assert (
            _add_column_sql("app_config", config.c.allow_lan_access, pg)
            == "ALTER TABLE app_config ADD COLUMN allow_lan_access BOOLEAN DEFAULT false"
        )
        assert (
            _add_column_sql("app_config", config.c.watchdog_enabled, pg)
            == "ALTER TABLE app_config ADD COLUMN watchdog_enabled BOOLEAN DEFAULT true"
        )
        assert (
            _add_column_sql("disc_titles", titles.c.file_size_bytes, pg)
            == "ALTER TABLE disc_titles ADD COLUMN file_size_bytes BIGINT DEFAULT 0"
        )
        assert _add_column_sql("disc_jobs", jobs.c.created_at, pg).startswith(
            "ALTER TABLE disc_jobs ADD COLUMN created_at TIMESTAMP WITH TIME ZONE"
        )

    def test_model_default_literal_by_dialect(self):
        from app.database import _model_default_literal

        col = sa.Column("x", sa.Boolean(), default=True)
        assert _model_default_literal(col) == "1"
        assert _model_default_literal(col, "postgresql") == "true"

    def test_duplicate_column_errors(self):
        from app.database import _is_duplicate_column_error

        sqlite_dup = OperationalError("ALTER", {}, Exception("duplicate column name: x"))
        pg_dup = ProgrammingError(
            "ALTER", {}, Exception('column "x" of relation "disc_jobs" already exists')
        )
        pg_table = ProgrammingError("CREATE", {}, Exception('relation "t" already exists'))
        other = OperationalError("ALTER", {}, Exception("no such table: t"))
        assert _is_duplicate_column_error(sqlite_dup)
        assert _is_duplicate_column_error(pg_dup)
        assert not _is_duplicate_column_error(pg_table)
        assert not _is_duplicate_column_error(other)


class TestFileFeaturesOnPostgres:
    def test_backup_before_migrate_does_nothing(self, tmp_path):
        from app.database_backup import backup_before_migrate, mark_startup_complete

        url = "postgresql+asyncpg://u:p@127.0.0.1:1/d"
        assert backup_before_migrate(url, SQLModel.metadata, "1.0") is None
        mark_startup_complete(url, "1.0")  # must not raise or write anything
        assert list(tmp_path.iterdir()) == []
