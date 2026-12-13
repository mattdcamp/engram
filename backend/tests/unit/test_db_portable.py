"""app.db_portable: the models' SQLite-flavoured columns, made to work on Postgres.

The hard requirement is that SQLite sees no difference at all: same DDL text,
same ``str(server_default.arg)`` (other tests read it), same stored values.
Postgres DDL is compiled without a server.
"""

import pytest
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.schema import CreateColumn, CreateTable
from sqlmodel import SQLModel

import app.models  # noqa: F401  (registers every table, applies make_portable)
from app.db_portable import (
    PortableBoolText,
    PortableUtcNow,
    bool_literal,
    make_portable,
    original_of,
    portable_column,
    portable_columns,
    server_default_sql,
)

SQLITE = sqlite.dialect()
PG = postgresql.dialect()


def _with_originals(table: sa.Table) -> sa.Table:
    """A copy of ``table`` with every column put back the way the model declared it."""
    metadata = sa.MetaData()
    for other in SQLModel.metadata.sorted_tables:  # so foreign keys resolve
        other.to_metadata(metadata)
    copy = metadata.tables[table.name]
    for column in copy.columns:
        original = original_of(table.c[column.name])
        if "type" in original:
            column.type = original["type"]
        if "server_default_arg" in original:
            column.server_default.arg = original["server_default_arg"]
    return copy


@pytest.mark.parametrize("table", SQLModel.metadata.sorted_tables, ids=lambda t: t.name)
def test_sqlite_ddl_is_unchanged(table):
    before = str(CreateTable(_with_originals(table)).compile(dialect=SQLITE))
    after = str(CreateTable(table).compile(dialect=SQLITE))
    assert after == before


def test_the_pass_changed_something_to_compare_against():
    """Guards the test above against comparing a table with itself."""
    changed = [
        f"{t.name}.{c.name}"
        for t in SQLModel.metadata.sorted_tables
        for c in t.columns
        if original_of(c)
    ]
    assert "app_config.allow_lan_access" in changed
    assert "disc_titles.file_size_bytes" in changed
    assert "fingerprint_contributions.queued_at" in changed


def test_str_of_server_defaults_is_unchanged():
    """test_discord_notifier and friends assert str(server_default.arg) == "0"."""
    for table in SQLModel.metadata.sorted_tables:
        for column in table.columns:
            original = original_of(column).get("server_default_arg")
            if original is not None:
                assert str(column.server_default.arg) == str(original)


@pytest.mark.parametrize("table", SQLModel.metadata.sorted_tables, ids=lambda t: t.name)
def test_postgres_ddl_has_no_sqlite_isms(table):
    ddl = str(CreateTable(table).compile(dialect=PG))
    assert "datetime(" not in ddl
    for column in table.columns:
        if isinstance(column.type, sa.Boolean) and column.server_default is not None:
            spec = str(CreateColumn(column).compile(dialect=PG))
            assert "DEFAULT 0" not in spec and "DEFAULT 1" not in spec, spec


def test_postgres_types():
    titles = SQLModel.metadata.tables["disc_titles"]
    ddl = str(CreateTable(titles).compile(dialect=PG))
    assert "file_size_bytes BIGINT" in ddl
    # Keys stay INTEGER (SERIAL for the primary key) so foreign keys match.
    assert "id SERIAL" in ddl
    assert "job_id INTEGER" in ddl
    retractions = SQLModel.metadata.tables["fingerprint_retractions"]
    ddl = str(CreateTable(retractions).compile(dialect=PG))
    assert "queued_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP" in ddl
    config = SQLModel.metadata.tables["app_config"]
    spec = str(CreateColumn(config.c.allow_lan_access).compile(dialect=PG))
    assert "DEFAULT false" in spec
    spec = str(CreateColumn(config.c.watchdog_enabled).compile(dialect=PG))
    assert "DEFAULT true" in spec


def test_integer_types_still_look_like_integers():
    """_add_missing_columns' isinstance checks must keep matching."""
    titles = SQLModel.metadata.tables["disc_titles"]
    assert isinstance(titles.c.file_size_bytes.type, sa.Integer)


def test_make_portable_is_idempotent():
    before = {
        (t.name, c.name): (repr(c.type), str(c.server_default.arg) if c.server_default else None)
        for t in SQLModel.metadata.sorted_tables
        for c in t.columns
    }
    make_portable(SQLModel.metadata)
    after = {
        (t.name, c.name): (repr(c.type), str(c.server_default.arg) if c.server_default else None)
        for t in SQLModel.metadata.sorted_tables
        for c in t.columns
    }
    assert after == before


def test_datetime_fields_are_timestamptz_on_postgres():
    """SQLModel's UTCDateTime already does the right thing; the pass leaves it alone."""
    jobs = SQLModel.metadata.tables["disc_jobs"]
    assert not original_of(jobs.c.created_at)
    assert str(jobs.c.created_at.type.compile(dialect=PG)) == "TIMESTAMP WITH TIME ZONE"
    assert str(jobs.c.created_at.type.compile(dialect=SQLITE)) == "DATETIME"


class TestPortableColumn:
    def test_boolean_text_defaults(self):
        col = portable_column(sa.Column("x", sa.Boolean(), server_default=sa.text("1")))
        assert isinstance(col.server_default.arg, PortableBoolText)
        assert str(col.server_default.arg) == "1"
        assert server_default_sql(col, "sqlite") == "1"
        assert server_default_sql(col, "postgresql") == "true"

    def test_text_zero_on_a_non_boolean_is_left_alone(self):
        col = portable_column(sa.Column("x", sa.Float(), server_default=sa.text("0")))
        assert not isinstance(col.server_default.arg, PortableBoolText)
        assert server_default_sql(col, "postgresql") == "0"

    def test_plain_string_default_is_left_alone(self):
        col = portable_column(sa.Column("x", sa.Boolean(), server_default="0"))
        assert col.server_default.arg == "0"
        assert server_default_sql(col, "postgresql") == "0"

    def test_datetime_now(self):
        col = portable_column(
            sa.Column("at", sa.DateTime(), server_default=sa.text("(datetime('now'))"))
        )
        assert isinstance(col.server_default.arg, PortableUtcNow)
        assert server_default_sql(col, "sqlite") == "(datetime('now'))"
        assert server_default_sql(col, "postgresql") == "timezone('utc', now())"

    def test_datetime_now_on_a_timezone_column(self):
        col = portable_column(
            sa.Column("at", sa.DateTime(timezone=True), server_default=sa.text("(datetime('now'))"))
        )
        assert server_default_sql(col, "sqlite") == "(datetime('now'))"
        assert server_default_sql(col, "postgresql") == "CURRENT_TIMESTAMP"

    def test_keys_keep_integer(self):
        pk = portable_column(sa.Column("id", sa.Integer(), primary_key=True))
        fk = portable_column(sa.Column("job_id", sa.Integer(), sa.ForeignKey("disc_jobs.id")))
        plain = portable_column(sa.Column("n", sa.Integer()))
        assert str(pk.type.compile(dialect=PG)) == "INTEGER"
        assert str(fk.type.compile(dialect=PG)) == "INTEGER"
        assert str(plain.type.compile(dialect=PG)) == "BIGINT"
        assert str(plain.type.compile(dialect=SQLITE)) == "INTEGER"

    def test_portable_columns_passes_constraints_through(self):
        constraint = sa.UniqueConstraint("a")
        items = portable_columns(sa.Column("a", sa.Integer()), constraint)
        assert items[1] is constraint


def test_bool_literal():
    assert bool_literal(True, "sqlite") == "1"
    assert bool_literal(False, "sqlite") == "0"
    assert bool_literal(True, "postgresql") == "true"
    assert bool_literal(False, "postgresql") == "false"


def test_revision_create_tables_compile_the_same_on_sqlite_and_cleanly_on_postgres():
    """The guarded op.create_table columns, rendered as their revisions now build them."""
    table = sa.Table(
        "fingerprint_retractions_check",
        sa.MetaData(),
        *portable_columns(
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column(
                "queued_at",
                sa.DateTime(),
                nullable=False,
                server_default=sa.text("(datetime('now'))"),
            ),
            sa.Column("record_only", sa.Boolean(), nullable=False, server_default=sa.text("0")),
            sa.Column("upload_attempts", sa.Integer(), nullable=False, server_default="0"),
        ),
    )
    lite = str(CreateTable(table).compile(dialect=SQLITE))
    assert "queued_at DATETIME DEFAULT (datetime('now')) NOT NULL" in lite
    assert "record_only BOOLEAN DEFAULT 0 NOT NULL" in lite
    assert "upload_attempts INTEGER DEFAULT '0' NOT NULL" in lite
    pg = str(CreateTable(table).compile(dialect=PG))
    assert "DEFAULT timezone('utc', now())" in pg
    assert "record_only BOOLEAN DEFAULT false NOT NULL" in pg


def test_enable_fingerprint_revision_binds_a_boolean():
    import importlib.util
    from pathlib import Path

    path = (
        Path(__file__).parents[2]
        / "migrations"
        / "versions"
        / "257485de2655_enable_fingerprint_identification_.py"
    )
    spec = importlib.util.spec_from_file_location("rev_257485de2655", path)
    rev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rev)
    stmt = rev._app_config.update().values(enable_fingerprint_identification=True)
    lite = str(stmt.compile(dialect=SQLITE, compile_kwargs={"literal_binds": True}))
    pg = str(stmt.compile(dialect=PG, compile_kwargs={"literal_binds": True}))
    assert lite == "UPDATE app_config SET enable_fingerprint_identification=1"
    assert pg == "UPDATE app_config SET enable_fingerprint_identification=true"
