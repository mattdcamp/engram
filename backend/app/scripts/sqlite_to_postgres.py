"""Copy an Engram SQLite database into an empty Postgres database, and prove it.

    python -m app.scripts.sqlite_to_postgres --sqlite /config/engram.db \\
        --postgres postgresql://engram:...@engram-postgres:5432/engram

Stop Engram first. The SQLite file is opened read-only (``mode=ro``) and is never
written. The run:

1. refuses unless the SQLite file is at the Alembic head of this build and has
   every table and column the models define;
2. refuses if any Engram table in the target already has rows, unless
   ``--wipe-target`` (which empties them first);
3. checks foreign keys: SQLite never enforced them, Postgres does. A row whose
   key points at a missing parent stops the run (``--orphans fail``, default)
   before anything is written, or with ``--orphans fix`` a nullable key is set to
   NULL and a row with a non-null dangling key is skipped; both are listed;
4. creates the schema the way ``init_db()`` does on a fresh database
   (``create_all`` + ``alembic stamp head``) and copies every table in dependency
   order, by primary key, in batches, all in one transaction;
5. moves every serial sequence past the copied ids;
6. reads every table back and compares row count and a SHA-256 over the rows
   with what was read from SQLite. Exit code 0 only if every table matches.

Rollback is pointing ``DATABASE_URL`` back at the SQLite file.
"""

from __future__ import annotations

import argparse
import hashlib
import logging
import sqlite3
import sys
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from datetime import date, datetime, time
from decimal import Decimal
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.engine import make_url
from sqlmodel import SQLModel

import app.models  # noqa: F401  (registers every table, applies app.db_portable)
from app.db_dialect import is_postgres, sync_url

logger = logging.getLogger("sqlite_to_postgres")

ALEMBIC_INI = Path(__file__).resolve().parents[2] / "alembic.ini"
DEFAULT_BATCH_SIZE = 500
ORPHANS_FAIL = "fail"
ORPHANS_FIX = "fix"


class MoveError(Exception):
    """The move refused to start, or could not finish; nothing to retry blindly."""


# ---------------------------------------------------------------------------
# Pure parts: canonical row form, checksums, foreign-key handling
# ---------------------------------------------------------------------------

_FIELD_SEP = "\x1f"
_ROW_SEP = "\x1e"


def canonical_value(value: object) -> str:
    """One column value as text that is equal exactly when the values are equal.

    Typed by a one-letter prefix so ``1``, ``1.0``, ``True`` and ``"1"`` differ,
    and NULL differs from the empty string.
    """
    if value is None:
        return "N"
    if isinstance(value, bool):
        return "b1" if value else "b0"
    if isinstance(value, int):
        return f"i{value}"
    if isinstance(value, float):
        return f"f{value!r}"
    if isinstance(value, Decimal):
        return f"d{value}"
    if isinstance(value, str):
        return f"s{value}"
    if isinstance(value, (bytes, bytearray, memoryview)):
        return f"x{bytes(value).hex()}"
    if isinstance(value, datetime):
        return f"t{value.isoformat()}"
    if isinstance(value, date):
        return f"D{value.isoformat()}"
    if isinstance(value, time):
        return f"T{value.isoformat()}"
    return f"r{value!r}"


def canonical_row(values: Iterable[object]) -> str:
    return _FIELD_SEP.join(canonical_value(v) for v in values)


@dataclass
class TableDigest:
    """Running row count and SHA-256 over a table's rows, in primary-key order."""

    rows: int = 0
    _hash: hashlib._Hash = field(default_factory=hashlib.sha256, repr=False)

    def add(self, values: Iterable[object]) -> None:
        self._hash.update((canonical_row(values) + _ROW_SEP).encode("utf-8", "surrogatepass"))
        self.rows += 1

    @property
    def hexdigest(self) -> str:
        return self._hash.hexdigest()


@dataclass(frozen=True)
class ForeignKeyRef:
    column: str  # column in the child table
    parent_table: str
    parent_column: str
    nullable: bool


def foreign_keys_of(table: sa.Table) -> list[ForeignKeyRef]:
    refs = []
    for column in table.columns:
        for fk in column.foreign_keys:
            refs.append(
                ForeignKeyRef(
                    column=column.name,
                    parent_table=fk.column.table.name,
                    parent_column=fk.column.name,
                    nullable=bool(column.nullable),
                )
            )
    return refs


@dataclass
class OrphanReport:
    """Rows whose foreign key pointed at a row that does not exist."""

    nulled: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)

    @property
    def count(self) -> int:
        return len(self.nulled) + len(self.skipped)


def resolve_orphans(
    table: sa.Table,
    row: dict,
    refs: list[ForeignKeyRef],
    present: dict[tuple[str, str], set],
    report: OrphanReport,
) -> dict | None:
    """Apply the orphan rule to one row: the row (maybe with keys set to NULL), or None to skip.

    ``present[(parent_table, parent_column)]`` holds the parent keys that exist in
    the target (copied, not skipped). Every dangling key is recorded in ``report``.
    """
    pk = ",".join(str(row[c.name]) for c in table.primary_key.columns)
    fixed = row
    for ref in refs:
        value = row[ref.column]
        if value is None or value in present[(ref.parent_table, ref.parent_column)]:
            continue
        where = (
            f"{table.name}[{pk}].{ref.column}={value!r} -> missing "
            f"{ref.parent_table}.{ref.parent_column}"
        )
        if not ref.nullable:
            report.skipped.append(where)
            return None
        report.nulled.append(where)
        if fixed is row:
            fixed = dict(row)
        fixed[ref.column] = None
    return fixed


# ---------------------------------------------------------------------------
# Source, target, schema
# ---------------------------------------------------------------------------


def open_sqlite_readonly(path: Path) -> sa.Engine:
    """An engine on the SQLite file that cannot write to it (``mode=ro``)."""
    path = Path(path).resolve()
    if not path.is_file():
        raise MoveError(f"SQLite file not found: {path}")
    wal = path.with_name(path.name + "-wal")
    if wal.exists() and wal.stat().st_size > 0:
        raise MoveError(
            f"{wal} is not empty: Engram is still running or did not shut down cleanly. "
            "Stop Engram, or run against a copy made with: "
            f'sqlite3 "{path}" ".backup engram-copy.db"'
        )
    uri = path.as_uri() + "?mode=ro"
    return sa.create_engine(
        "sqlite://",
        creator=lambda: sqlite3.connect(uri, uri=True),
        poolclass=sa.pool.NullPool,
    )


def alembic_head() -> str:
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    head = ScriptDirectory.from_config(Config(str(ALEMBIC_INI))).get_current_head()
    if head is None:
        raise MoveError("No Alembic head found")
    return head


def _alembic_revision(conn: sa.Connection) -> str | None:
    if "alembic_version" not in sa.inspect(conn).get_table_names():
        return None
    return conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalar()


def check_source(conn: sa.Connection, metadata: sa.MetaData, head: str) -> list[str]:
    """Refuse a source this build cannot copy faithfully; return warnings otherwise."""
    revision = _alembic_revision(conn)
    if revision != head:
        raise MoveError(
            f"The SQLite file is at Alembic revision {revision or '(none)'}, this build's "
            f"head is {head}. Start this version of Engram once on the SQLite file so it "
            "upgrades it, stop it, and run the move again."
        )
    inspector = sa.inspect(conn)
    tables = set(inspector.get_table_names())
    warnings: list[str] = []
    problems: list[str] = []
    for table in metadata.sorted_tables:
        if table.name not in tables:
            problems.append(f"table {table.name} is missing")
            continue
        actual = {c["name"] for c in inspector.get_columns(table.name)}
        expected = {c.name for c in table.columns}
        problems += [f"column {table.name}.{c} is missing" for c in sorted(expected - actual)]
        warnings += [
            f"column {table.name}.{c} is not in the models and is not copied"
            for c in sorted(actual - expected)
        ]
    for name in sorted(tables - set(metadata.tables) - {"alembic_version"}):
        warnings.append(f"table {name} is not in the models and is not copied")
    if problems:
        raise MoveError("The SQLite schema does not match the models: " + "; ".join(problems))
    return warnings


def target_row_counts(conn: sa.Connection, metadata: sa.MetaData) -> dict[str, int]:
    existing = set(sa.inspect(conn).get_table_names())
    return {
        t.name: conn.execute(sa.select(sa.func.count()).select_from(t)).scalar_one()
        for t in metadata.sorted_tables
        if t.name in existing
    }


def create_schema(conn: sa.Connection, metadata: sa.MetaData) -> None:
    """What init_db() does on a fresh database: create_all, then stamp Alembic at head."""
    from alembic import command
    from alembic.config import Config

    metadata.create_all(conn)
    cfg = Config(str(ALEMBIC_INI))
    cfg.attributes["connection"] = conn
    cfg.attributes["configure_logger"] = False
    command.stamp(cfg, "head")


def reset_sequences(conn: sa.Connection, metadata: sa.MetaData) -> list[str]:
    """Move each serial sequence past the largest copied id (Postgres only)."""
    if conn.dialect.name != "postgresql":
        return []
    quote = conn.dialect.identifier_preparer.quote
    done = []
    for table in metadata.sorted_tables:
        pk = list(table.primary_key.columns)
        if len(pk) != 1 or not isinstance(pk[0].type, sa.Integer):
            continue
        column = pk[0].name
        sequence = conn.execute(
            sa.text("SELECT pg_get_serial_sequence(:t, :c)"), {"t": table.name, "c": column}
        ).scalar()
        if not sequence:
            continue
        conn.execute(
            sa.text(
                f"SELECT setval(CAST(:s AS regclass), COALESCE(MAX({quote(column)}), 1), MAX({quote(column)}) "
                f"IS NOT NULL) FROM {quote(table.name)}"
            ),
            {"s": sequence},
        )
        done.append(f"{table.name}.{column}")
    return done


# ---------------------------------------------------------------------------
# The move
# ---------------------------------------------------------------------------


@dataclass
class TableResult:
    name: str
    source_rows: int = 0
    sent: TableDigest = field(default_factory=TableDigest)
    readback: TableDigest | None = None

    @property
    def ok(self) -> bool:
        return (
            self.readback is not None
            and self.sent.rows == self.readback.rows
            and self.sent.hexdigest == self.readback.hexdigest
        )


@dataclass
class MoveReport:
    tables: list[TableResult] = field(default_factory=list)
    orphans: OrphanReport = field(default_factory=OrphanReport)
    warnings: list[str] = field(default_factory=list)
    sequences: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return all(t.ok for t in self.tables)


def _ordered_select(table: sa.Table) -> sa.Select:
    return sa.select(*table.columns).order_by(*table.primary_key.columns)


def _source_rows(conn: sa.Connection, table: sa.Table, batch_size: int) -> Iterator[dict]:
    result = conn.execute(_ordered_select(table))
    names = [c.name for c in table.columns]
    while batch := result.fetchmany(batch_size):
        for row in batch:
            yield dict(zip(names, row, strict=True))


def _plan_rows(
    conn: sa.Connection,
    metadata: sa.MetaData,
    batch_size: int,
    report: OrphanReport,
    on_table: Callable[[sa.Table, Iterator[dict]], None],
) -> dict[str, int]:
    """Stream every table's rows, after the orphan rule, to ``on_table``.

    Returns the source row count per table. Parent keys that make it through
    are remembered so a child of a skipped row is itself treated as an orphan.
    """
    referenced = {
        (ref.parent_table, ref.parent_column)
        for t in metadata.sorted_tables
        for ref in foreign_keys_of(t)
    }
    present: dict[tuple[str, str], set] = {key: set() for key in referenced}
    source_counts: dict[str, int] = {}

    for table in metadata.sorted_tables:
        refs = foreign_keys_of(table)
        remember = [key for key in referenced if key[0] == table.name]
        counter = {"n": 0}

        def rows(table=table, refs=refs, remember=remember, counter=counter):
            for row in _source_rows(conn, table, batch_size):
                counter["n"] += 1
                kept = resolve_orphans(table, row, refs, present, report) if refs else row
                if kept is None:
                    continue
                for key in remember:
                    present[key].add(kept[key[1]])
                yield kept

        on_table(table, rows())
        source_counts[table.name] = counter["n"]
    return source_counts


def _drain(_table: sa.Table, rows: Iterator[dict]) -> None:
    for _ in rows:
        pass


def move(
    source: sa.Engine,
    target: sa.Engine,
    *,
    metadata: sa.MetaData | None = None,
    batch_size: int = DEFAULT_BATCH_SIZE,
    wipe_target: bool = False,
    orphans: str = ORPHANS_FAIL,
) -> MoveReport:
    """Copy ``source`` (Engram SQLite, read-only) into ``target`` and verify it.

    ``target`` is any SQLAlchemy engine (Postgres in production; the unit tests
    use a second SQLite file). Raises MoveError when it refuses to start.
    """
    metadata = metadata if metadata is not None else SQLModel.metadata
    if orphans not in (ORPHANS_FAIL, ORPHANS_FIX):
        raise MoveError(f"--orphans must be {ORPHANS_FAIL} or {ORPHANS_FIX}")
    report = MoveReport()
    head = alembic_head()

    with source.connect() as src:
        report.warnings += check_source(src, metadata, head)

        # Dry pass: find orphans before anything is written.
        preflight = OrphanReport()
        _plan_rows(src, metadata, batch_size, preflight, _drain)
        if preflight.count and orphans == ORPHANS_FAIL:
            listed = "\n  ".join((preflight.skipped + preflight.nulled)[:50])
            more = f"\n  ... and {preflight.count - 50} more" if preflight.count > 50 else ""
            raise MoveError(
                f"{preflight.count} row(s) point at a row that does not exist (SQLite does "
                "not enforce foreign keys; Postgres does). Nothing was written. Re-run with "
                "--orphans fix to set nullable keys to NULL and skip the other rows:\n  "
                + listed
                + more
            )

        with target.connect() as tgt:
            counts = target_row_counts(tgt, metadata)
            tgt.rollback()
        filled = {name: n for name, n in counts.items() if n}
        if filled and not wipe_target:
            raise MoveError(
                "The target already has rows ("
                + ", ".join(f"{name}: {n}" for name, n in sorted(filled.items()))
                + "). Nothing was written. Use --wipe-target to empty it first."
            )

        results: dict[str, TableResult] = {}
        with target.begin() as tgt:
            if wipe_target:
                existing = set(sa.inspect(tgt).get_table_names())
                for table in reversed(metadata.sorted_tables):
                    if table.name in existing:
                        tgt.execute(table.delete())
            create_schema(tgt, metadata)

            def copy_table(table: sa.Table, rows: Iterator[dict]) -> None:
                result = results.setdefault(table.name, TableResult(table.name))
                names = [c.name for c in table.columns]
                batch: list[dict] = []
                for row in rows:
                    result.sent.add(row[n] for n in names)
                    batch.append(row)
                    if len(batch) >= batch_size:
                        tgt.execute(table.insert(), batch)
                        batch = []
                if batch:
                    tgt.execute(table.insert(), batch)
                logger.info(f"copied {table.name}: {result.sent.rows} row(s)")

            source_counts = _plan_rows(src, metadata, batch_size, report.orphans, copy_table)
            for name, n in source_counts.items():
                results[name].source_rows = n
            report.sequences = reset_sequences(tgt, metadata)

    report.tables = [results[t.name] for t in metadata.sorted_tables]
    verify(target, metadata, report.tables)
    return report


def verify(target: sa.Engine, metadata: sa.MetaData, tables: list[TableResult]) -> None:
    """Read every table back from the target and fill in each result's readback digest."""
    by_name = {t.name: t for t in tables}
    with target.connect() as conn:
        for table in metadata.sorted_tables:
            digest = TableDigest()
            for row in conn.execute(_ordered_select(table)):
                digest.add(row)
            by_name[table.name].readback = digest
        conn.rollback()


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _print_report(report: MoveReport, out=print) -> None:
    for warning in report.warnings:
        out(f"warning: {warning}")
    for line in report.orphans.nulled:
        out(f"orphan set to NULL: {line}")
    for line in report.orphans.skipped:
        out(f"orphan row skipped: {line}")
    width = max((len(t.name) for t in report.tables), default=10)
    for t in report.tables:
        readback = t.readback.rows if t.readback else "-"
        status = "ok" if t.ok else "MISMATCH"
        out(
            f"{t.name:<{width}}  source {t.source_rows:>7}  sent {t.sent.rows:>7}  "
            f"target {readback:>7}  sha256 {t.sent.hexdigest[:16]}  {status}"
        )
    if report.sequences:
        out("sequences reset: " + ", ".join(report.sequences))
    out("RESULT: every table matches" if report.ok else "RESULT: MISMATCH, see above")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m app.scripts.sqlite_to_postgres",
        description="Copy an Engram SQLite database into an empty Postgres database.",
    )
    parser.add_argument("--sqlite", required=True, type=Path, help="the SQLite file (read-only)")
    parser.add_argument(
        "--postgres", required=True, help="postgresql://user:pass@host:5432/db (any driver)"
    )
    parser.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE)
    parser.add_argument(
        "--wipe-target",
        action="store_true",
        help="empty every Engram table in the target first (otherwise a non-empty target is refused)",
    )
    parser.add_argument(
        "--orphans",
        choices=[ORPHANS_FAIL, ORPHANS_FIX],
        default=ORPHANS_FAIL,
        help="rows whose foreign key points nowhere: stop (default) or fix",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s")

    if not is_postgres(args.postgres):
        print("--postgres must be a postgresql:// URL", file=sys.stderr)
        return 2
    if args.batch_size < 1:
        print("--batch-size must be at least 1", file=sys.stderr)
        return 2

    target_url = sync_url(args.postgres)
    print(f"source: {args.sqlite.resolve()} (read-only)")
    print(f"target: {make_url(target_url).render_as_string(hide_password=True)}")
    try:
        source = open_sqlite_readonly(args.sqlite)
        target = sa.create_engine(target_url, poolclass=sa.pool.NullPool)
        report = move(
            source,
            target,
            batch_size=args.batch_size,
            wipe_target=args.wipe_target,
            orphans=args.orphans,
        )
    except MoveError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 1
    _print_report(report)
    return 0 if report.ok else 1


if __name__ == "__main__":
    sys.exit(main())
