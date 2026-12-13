"""Schema details that differ between SQLite and Postgres, fixed in one place.

The models (and the Alembic revisions) were written for SQLite. Three of their
habits break on Postgres:

* boolean ``server_default=text("0")`` / ``text("1")``: Postgres refuses an
  integer default on a ``BOOLEAN`` column;
* ``server_default=text("(datetime('now'))")``: a SQLite function;
* ``int`` fields become ``INTEGER``, which is 64-bit on SQLite but 32-bit on
  Postgres (a Blu-ray title's ``file_size_bytes`` overflows it).

``make_portable(metadata)`` rewrites those columns so that SQLite compiles and
binds exactly as before (same DDL text, same ``str(server_default.arg)``, same
stored values) while Postgres gets ``false``/``true``, ``CURRENT_TIMESTAMP`` and
``BIGINT``. It runs once, when ``app.models`` is imported. ``portable_column``
does the same for a single Column (the Alembic guards use it).

Datetimes need nothing here: SQLModel 0.0.50 types every ``datetime`` field as
``UTCDateTime`` (``DateTime(timezone=True)``: aware values in, aware UTC out),
which is ``TIMESTAMP WITH TIME ZONE`` on Postgres.
"""

from __future__ import annotations

from sqlalchemy import BigInteger, Boolean, Column, Integer, MetaData
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.schema import DefaultClause
from sqlalchemy.sql.elements import TextClause

_SQLITE_NOW = "(datetime('now'))"
# For TIMESTAMP WITH TIME ZONE (the models' UTCDateTime) the instant is enough.
_PG_NOW_TZ = "CURRENT_TIMESTAMP"
# For a plain TIMESTAMP (a revision's sa.DateTime()), store UTC wall-clock time
# whatever the server's TimeZone setting, as SQLite's datetime('now') does.
_PG_NOW_NAIVE = "timezone('utc', now())"
_ORIGINAL_KEY = "portable_original"


class PortableText(TextClause):
    """A ``text()`` default whose SQL depends on the dialect.

    Its own text (what ``str()`` and every non-Postgres dialect see) is the
    original SQLite text, so nothing changes outside Postgres.
    """

    inherit_cache = True
    postgres_text: str = ""

    def render(self, dialect_name: str) -> str:
        return self.postgres_text if dialect_name == "postgresql" else self.text


class PortableBoolText(PortableText):
    inherit_cache = True

    def __init__(self, value: bool):
        super().__init__("1" if value else "0")
        self.postgres_text = "true" if value else "false"


class PortableUtcNow(PortableText):
    inherit_cache = True

    def __init__(self, timezone: bool):
        super().__init__(_SQLITE_NOW)
        self.postgres_text = _PG_NOW_TZ if timezone else _PG_NOW_NAIVE


@compiles(PortableBoolText, "postgresql")
@compiles(PortableUtcNow, "postgresql")
def _compile_portable_pg(element, compiler, **kw):
    return element.postgres_text


def _bool_text_value(text: str) -> bool | None:
    stripped = text.strip()
    if stripped == "1":
        return True
    if stripped == "0":
        return False
    return None


def _is_key(column: Column) -> bool:
    return bool(column.primary_key or column.foreign_keys)


def portable_column(column: Column) -> Column:
    """Rewrite one Column in place (and return it). Idempotent.

    Only exact ``Integer`` types and ``TextClause`` server defaults are touched; anything already portable, or of another type, is left alone.
    """
    original: dict = {}

    server_default = column.server_default
    if isinstance(server_default, DefaultClause):
        arg = server_default.arg
        if isinstance(arg, TextClause) and not isinstance(arg, PortableText):
            replacement: PortableText | None = None
            bool_value = _bool_text_value(arg.text)
            if isinstance(column.type, Boolean) and bool_value is not None:
                replacement = PortableBoolText(bool_value)
            elif arg.text.strip() == _SQLITE_NOW:
                replacement = PortableUtcNow(bool(getattr(column.type, "timezone", False)))
            if replacement is not None:
                original["server_default_arg"] = arg
                server_default.arg = replacement

    col_type = column.type
    if type(col_type) is Integer and not _is_key(column) and not col_type._variant_mapping:
        original["type"] = col_type
        column.type = col_type.with_variant(BigInteger(), "postgresql")

    if original:
        column.info.setdefault(_ORIGINAL_KEY, original)
    return column


def portable_columns(*items):
    """``portable_column`` over the Columns among ``items`` (for ``op.create_table``).

    Constraints and other schema items pass through untouched, in order.
    """
    return [portable_column(i) if isinstance(i, Column) else i for i in items]


def make_portable(metadata: MetaData) -> None:
    """Apply ``portable_column`` to every column of every table. Idempotent."""
    for table in metadata.tables.values():
        for column in table.columns:
            portable_column(column)


def original_of(column: Column) -> dict:
    """What ``portable_column`` replaced on this column (for tests)."""
    return column.info.get(_ORIGINAL_KEY, {})


def server_default_sql(column: Column, dialect_name: str) -> str:
    """A column's server default as SQL text for a hand-written ``ALTER TABLE``.

    Plain strings and plain ``text()`` defaults come out exactly as before
    (``str(arg)``); portable defaults come out in the dialect's form.
    """
    arg = column.server_default.arg
    if isinstance(arg, PortableText):
        return arg.render(dialect_name)
    return str(arg)


def bool_literal(value: bool, dialect_name: str) -> str:
    """A boolean as a SQL literal: ``1``/``0`` on SQLite, ``true``/``false`` on Postgres."""
    if dialect_name == "postgresql":
        return "true" if value else "false"
    return "1" if value else "0"
