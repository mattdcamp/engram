"""Which database engine a URL names, and the engine options that go with it.

SQLite (aiosqlite) is the default and the only engine most installs use.
Postgres (asyncpg for the app, psycopg for the synchronous paths: Alembic and
``config_service.get_config_sync``) is opt-in through ``DATABASE_URL``.

Nothing here imports a database driver: SQLAlchemy loads the driver when an
engine is created, so a SQLite install never needs asyncpg or psycopg.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy.engine import URL, make_url

_PG_ASYNC_DRIVER = "asyncpg"
_PG_SYNC_DRIVER = "psycopg"


def _parse(url: str | URL) -> URL:
    if isinstance(url, URL):
        return url
    # postgres:// is what many tools (and Heroku-style secrets) emit; SQLAlchemy
    # only knows postgresql://.
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    return make_url(url)


def backend_name(url: str | URL) -> str:
    """``sqlite`` or ``postgresql`` (or whatever else the URL names)."""
    return _parse(url).get_backend_name()


def is_sqlite(url: str | URL) -> bool:
    return backend_name(url) == "sqlite"


def is_postgres(url: str | URL) -> bool:
    return backend_name(url) == "postgresql"


def _render(url: URL) -> str:
    return url.render_as_string(hide_password=False)


def async_url(url: str | URL) -> str:
    """The URL for the app's async engine.

    A Postgres URL without a driver, or with the sync driver, gets asyncpg.
    Everything else is returned unchanged (SQLite URLs already name aiosqlite).
    """
    parsed = _parse(url)
    if parsed.get_backend_name() == "postgresql":
        return _render(parsed.set(drivername=f"postgresql+{_PG_ASYNC_DRIVER}"))
    return url if isinstance(url, str) else _render(url)


def sync_url(url: str | URL) -> str:
    """The URL for a synchronous engine on the same database.

    ``sqlite+aiosqlite`` -> ``sqlite`` (the stdlib driver);
    ``postgresql[+asyncpg]`` -> ``postgresql+psycopg``.
    """
    if isinstance(url, str) and url.startswith("sqlite"):
        # Exactly what every caller did before Postgres support existed, so a
        # SQLite URL (Windows paths, file: URIs, query strings) is never re-rendered.
        return url.replace("+aiosqlite", "")
    parsed = _parse(url)
    name = parsed.get_backend_name()
    if name == "sqlite":
        return _render(parsed.set(drivername="sqlite"))
    if name == "postgresql":
        return _render(parsed.set(drivername=f"postgresql+{_PG_SYNC_DRIVER}"))
    return _render(parsed)


def _is_sqlite_memory(url: URL) -> bool:
    database = url.database
    return not database or database == ":memory:"


def async_engine_kwargs(url: str | URL, settings: Any) -> dict[str, Any]:
    """Keyword arguments for ``create_async_engine`` on this URL.

    SQLite keeps exactly the options it always had (``check_same_thread`` and
    the 20 + 80 pool). Postgres gets its own smaller pool (every pooled
    connection is a server process), pre-ping and recycling.
    """
    common: dict[str, Any] = {"echo": settings.db_echo, "future": True}
    if is_postgres(url):
        return {
            **common,
            "pool_size": settings.db_pg_pool_size,
            "max_overflow": settings.db_pg_max_overflow,
            "pool_timeout": settings.db_pool_timeout,
            "pool_pre_ping": True,
            "pool_recycle": 1800,
        }
    return {
        **common,
        "connect_args": {"check_same_thread": False},  # Needed for SQLite
        "pool_size": settings.db_pool_size,
        "max_overflow": settings.db_max_overflow,
        "pool_timeout": settings.db_pool_timeout,
    }


def sync_engine_kwargs(url: str | URL, settings: Any) -> dict[str, Any]:
    """Keyword arguments for a synchronous ``create_engine`` on this URL.

    Mirrors ``async_engine_kwargs``. An in-memory SQLite database gets no pool
    sizing (SQLAlchemy uses a SingletonThreadPool there, which takes none).
    """
    parsed = _parse(url)
    if parsed.get_backend_name() == "postgresql":
        return {
            "echo": settings.db_echo,
            "pool_size": settings.db_pg_pool_size,
            "max_overflow": settings.db_pg_max_overflow,
            "pool_timeout": settings.db_pool_timeout,
            "pool_pre_ping": True,
            "pool_recycle": 1800,
        }
    kwargs: dict[str, Any] = {
        "echo": settings.db_echo,
        "connect_args": {"check_same_thread": False},
    }
    if not _is_sqlite_memory(parsed):
        kwargs.update(
            pool_size=settings.db_pool_size,
            max_overflow=settings.db_max_overflow,
            pool_timeout=settings.db_pool_timeout,
        )
    return kwargs
