"""The SQLite -> Postgres data move, minus Postgres.

Everything except the sequence reset is engine-independent, so the move runs
here SQLite -> SQLite: refusals, orphan handling, batching, checksums, and that
the source file is never modified. tests/unit/test_postgres_optin.py repeats
the round trip against a real Postgres when one is configured.
"""

import hashlib
from datetime import UTC, datetime
from decimal import Decimal

import pytest
import sqlalchemy as sa
from sqlmodel import Session, SQLModel

import app.models  # noqa: F401
from app.models import (
    AppConfig,
    AuthSession,
    BoxSet,
    DiscContribution,
    DiscJob,
    DiscTitle,
    FingerprintContribution,
    HistoryEdit,
    RipSample,
    ShowOrderingPreference,
    UiPreference,
)
from app.models.fingerprint import FingerprintRetraction
from app.models.push import PushDevice, PushVapidKeys
from app.scripts import sqlite_to_postgres as mover

BIG = 40 * 1024**3  # a 40 GB title: past 32-bit INTEGER


# ---------------------------------------------------------------------------
# Pure parts
# ---------------------------------------------------------------------------


class TestCanonicalValue:
    def test_types_are_distinguished(self):
        values = [None, "", "1", 1, 1.0, True, b"1", Decimal("1")]
        assert len({mover.canonical_value(v) for v in values}) == len(values)

    def test_values(self):
        assert mover.canonical_value(False) == "b0"
        assert mover.canonical_value(BIG) == f"i{BIG}"
        assert mover.canonical_value(0.1) == "f0.1"
        assert mover.canonical_value(b"\x00\xff") == "x00ff"
        assert mover.canonical_value(memoryview(b"\x01")) == "x01"
        when = datetime(2026, 12, 12, 1, 2, 3, 4, tzinfo=UTC)
        assert mover.canonical_value(when) == "t2026-12-12T01:02:03.000004+00:00"

    def test_naive_and_aware_datetimes_differ(self):
        naive = datetime(2026, 1, 1)
        assert mover.canonical_value(naive) != mover.canonical_value(naive.replace(tzinfo=UTC))


class TestTableDigest:
    def test_same_rows_same_digest(self):
        a, b = mover.TableDigest(), mover.TableDigest()
        for digest in (a, b):
            digest.add([1, "x", None])
            digest.add([2, "y", b"z"])
        assert a.rows == b.rows == 2
        assert a.hexdigest == b.hexdigest

    def test_order_and_field_boundaries_matter(self):
        a, b, c = mover.TableDigest(), mover.TableDigest(), mover.TableDigest()
        a.add(["ab", "c"])
        b.add(["a", "bc"])
        c.add(["c", "ab"])
        assert len({a.hexdigest, b.hexdigest, c.hexdigest}) == 3

    def test_lone_surrogates_do_not_crash(self):
        mover.TableDigest().add(["\ud800"])


class TestResolveOrphans:
    def _setup(self):
        table = SQLModel.metadata.tables["fingerprint_contributions"]
        refs = mover.foreign_keys_of(table)
        present = {("disc_titles", "id"): {1, 2}}
        return table, refs, present

    def test_foreign_keys_of(self):
        table, refs, _ = self._setup()
        assert refs == [mover.ForeignKeyRef("title_id", "disc_titles", "id", True)]
        titles = SQLModel.metadata.tables["disc_titles"]
        assert mover.foreign_keys_of(titles) == [
            mover.ForeignKeyRef("job_id", "disc_jobs", "id", False)
        ]

    def test_present_and_null_keys_pass(self):
        table, refs, present = self._setup()
        report = mover.OrphanReport()
        row = {"id": 7, "title_id": 2}
        assert mover.resolve_orphans(table, row, refs, present, report) is row
        row = {"id": 8, "title_id": None}
        assert mover.resolve_orphans(table, row, refs, present, report) is row
        assert report.count == 0

    def test_nullable_dangling_key_is_set_to_null(self):
        table, refs, present = self._setup()
        report = mover.OrphanReport()
        row = {"id": 9, "title_id": 99}
        fixed = mover.resolve_orphans(table, row, refs, present, report)
        assert fixed == {"id": 9, "title_id": None}
        assert row["title_id"] == 99  # the source row is not mutated
        assert report.nulled == [
            "fingerprint_contributions[9].title_id=99 -> missing disc_titles.id"
        ]

    def test_non_null_dangling_key_skips_the_row(self):
        titles = SQLModel.metadata.tables["disc_titles"]
        refs = mover.foreign_keys_of(titles)
        report = mover.OrphanReport()
        row = {"id": 3, "job_id": 5}
        assert (
            mover.resolve_orphans(titles, row, refs, {("disc_jobs", "id"): set()}, report) is None
        )
        assert report.skipped == ["disc_titles[3].job_id=5 -> missing disc_jobs.id"]


# ---------------------------------------------------------------------------
# End to end, SQLite -> SQLite
# ---------------------------------------------------------------------------


def _sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_source(path, *, orphan=False):
    """An Engram SQLite database at head, as init_db() would leave it, with data."""
    engine = sa.create_engine(f"sqlite:///{path}")
    with engine.begin() as conn:
        mover.create_schema(conn, SQLModel.metadata)
    when = datetime(2026, 12, 1, 20, 15, 30, 123456, tzinfo=UTC)
    with Session(engine) as session:
        session.add(AppConfig(makemkv_key="test-key", allow_lan_access=True))
        jobs = [DiscJob(drive_id="E:", volume_label=f"DISC_{i}", created_at=when) for i in range(7)]
        session.add_all(jobs)
        session.flush()
        for job in jobs:
            for n in range(3):
                session.add(
                    DiscTitle(
                        job_id=job.id,
                        title_index=n,
                        duration_seconds=2600 + n,
                        file_size_bytes=BIG + n,
                        chromaprint_blob=bytes(range(256)) * 4,
                        discdb_flagged=bool(n % 2),
                    )
                )
            session.add(RipSample(job_id=job.id, elapsed_s=1.5, rip_bps=12345678.9))
        session.flush()
        session.add(
            FingerprintContribution(
                title_id=1,
                chromaprint_blob=b"\x00\x01blob",
                tmdb_id=1400,
                match_confidence=0.97,
                match_source="engram_asr",
                pseudonym="p",
            )
        )
        session.add(
            HistoryEdit(job_id=1, kind="identity", summary="s", before_json="{}", after_json="{}")
        )
        session.add(UiPreference(key="theme", value='"dark"'))
        session.add(
            DiscContribution(
                disc_content_hash=b"\xde\xad",
                tmdb_id=1400,
                content_type="tv",
                season=1,
                titles_json="[]",
                pseudonym="p",
            )
        )
        session.add(
            FingerprintRetraction(pseudonym="p", tmdb_id=1400, fingerprint_sha256=b"\x01" * 32)
        )
        session.add(
            ShowOrderingPreference(tmdb_id=1400, ordering="dvd", tvdb_suggestion_dismissed=True)
        )
        session.add(BoxSet(kind="show", name="Show", tmdb_id=1400, season_first=1, season_last=2))
        session.add(AuthSession(id_hash="h", subject="s", created_at=when, expires_at=when))
        session.add(PushVapidKeys(public_key="pub", private_key_pem="pem", created_at=when))
        session.add(
            PushDevice(
                endpoint="https://push.invalid/1",
                p256dh="k",
                auth="a",
                label="phone",
                created_at=when,
            )
        )
        session.commit()
    if orphan:
        with engine.begin() as conn:
            # SQLite does not enforce foreign keys: a title of a deleted job, and a
            # contribution of a deleted title.
            conn.execute(sa.text("DELETE FROM disc_jobs WHERE id = 7"))
            conn.execute(
                sa.text(
                    "INSERT INTO fingerprint_contributions (chromaprint_blob, tmdb_id, "
                    "match_confidence, match_source, pseudonym, upload_attempts) "
                    "VALUES (x'00', 1, 0.5, 'x', 'p', 0)"
                )
            )
            conn.execute(
                sa.text("UPDATE fingerprint_contributions SET title_id = 999 WHERE id = 2")
            )
    engine.dispose()


@pytest.fixture
def source(tmp_path):
    path = tmp_path / "engram.db"
    _make_source(path)
    return path


@pytest.fixture
def target(tmp_path):
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'target.db'}")
    yield engine
    engine.dispose()


def _move(source_path, target, **kwargs):
    src = mover.open_sqlite_readonly(source_path)
    try:
        return mover.move(src, target, batch_size=4, **kwargs)
    finally:
        src.dispose()


def test_round_trip_copies_and_verifies_every_table(source, target):
    before = _sha256(source)
    mtime = source.stat().st_mtime_ns

    report = _move(source, target)

    assert report.ok
    counts = {t.name: t.sent.rows for t in report.tables}
    assert counts["disc_jobs"] == 7
    assert counts["disc_titles"] == 21
    assert counts["rip_samples"] == 7
    assert counts["app_config"] == 1
    assert {t.name for t in report.tables} == set(SQLModel.metadata.tables)
    assert all(t.sent.rows > 0 for t in report.tables), counts  # every table has data
    assert all(t.source_rows == t.sent.rows == t.readback.rows for t in report.tables)
    assert report.orphans.count == 0
    assert report.sequences == []  # SQLite target: nothing to reset

    with Session(target) as session:
        config = session.get(AppConfig, 1)
        assert config.makemkv_key == "test-key" and config.allow_lan_access is True
        title = session.get(DiscTitle, 21)
        assert title.file_size_bytes == BIG + 2
        assert title.chromaprint_blob == bytes(range(256)) * 4
        job = session.get(DiscJob, 1)
        assert job.created_at == datetime(2026, 12, 1, 20, 15, 30, 123456, tzinfo=UTC)
    with target.connect() as conn:
        assert conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalar() == (
            mover.alembic_head()
        )

    assert _sha256(source) == before
    assert source.stat().st_mtime_ns == mtime


def test_source_is_opened_read_only(source):
    engine = mover.open_sqlite_readonly(source)
    try:
        with engine.connect() as conn, pytest.raises(sa.exc.OperationalError, match="readonly"):
            conn.execute(sa.text("DELETE FROM disc_jobs"))
    finally:
        engine.dispose()


def test_refuses_a_non_empty_target_then_wipes_when_told(source, target):
    assert _move(source, target).ok
    with pytest.raises(mover.MoveError, match="already has rows"):
        _move(source, target)
    report = _move(source, target, wipe_target=True)
    assert report.ok
    with target.connect() as conn:
        assert conn.execute(sa.text("SELECT COUNT(*) FROM disc_jobs")).scalar() == 7


def test_an_empty_existing_schema_is_fine(source, target):
    with target.begin() as conn:
        SQLModel.metadata.create_all(conn)
    assert _move(source, target).ok


def test_orphans_stop_the_move_before_anything_is_written(tmp_path, target):
    path = tmp_path / "orphans.db"
    _make_source(path, orphan=True)
    with pytest.raises(mover.MoveError, match="Nothing was written") as excinfo:
        _move(path, target)
    assert "disc_titles[19].job_id=7 -> missing disc_jobs.id" in str(excinfo.value)
    assert sa.inspect(target).get_table_names() == []


def test_orphans_fix(tmp_path, target):
    path = tmp_path / "orphans.db"
    _make_source(path, orphan=True)
    report = _move(path, target, orphans=mover.ORPHANS_FIX)
    assert report.ok
    titles = next(t for t in report.tables if t.name == "disc_titles")
    assert (titles.source_rows, titles.sent.rows) == (21, 18)
    samples = next(t for t in report.tables if t.name == "rip_samples")
    assert (samples.source_rows, samples.sent.rows) == (7, 6)
    assert "fingerprint_contributions[2].title_id=999 -> missing disc_titles.id" in (
        report.orphans.nulled
    )
    assert len(report.orphans.skipped) == 4  # three titles and one rip sample of job 7


def test_refuses_a_source_behind_head(source, target):
    rw = sa.create_engine(f"sqlite:///{source}")
    with rw.begin() as conn:
        conn.execute(sa.text("UPDATE alembic_version SET version_num = 'd9cbecac097c'"))
    rw.dispose()
    with pytest.raises(mover.MoveError, match="Start this version of Engram once"):
        _move(source, target)


def test_refuses_a_source_missing_a_column(source, target):
    rw = sa.create_engine(f"sqlite:///{source}")
    with rw.begin() as conn:
        conn.execute(sa.text("ALTER TABLE disc_jobs DROP COLUMN note"))
    rw.dispose()
    with pytest.raises(mover.MoveError, match="disc_jobs.note is missing"):
        _move(source, target)


def test_extra_source_columns_are_reported_not_copied(source, target):
    rw = sa.create_engine(f"sqlite:///{source}")
    with rw.begin() as conn:
        conn.execute(sa.text("ALTER TABLE disc_jobs ADD COLUMN legacy_flag INTEGER"))
    rw.dispose()
    report = _move(source, target)
    assert report.ok
    assert "column disc_jobs.legacy_flag is not in the models and is not copied" in report.warnings


def test_refuses_a_live_wal(source):
    (source.parent / (source.name + "-wal")).write_bytes(b"x")
    with pytest.raises(mover.MoveError, match="still running"):
        mover.open_sqlite_readonly(source)


def test_detects_a_mismatch(source, target, monkeypatch):
    """If what lands in the target differs from what was read, the run fails."""
    real_verify = mover.verify

    def tampering_verify(engine, metadata, tables):
        with engine.begin() as conn:
            conn.execute(sa.text("UPDATE disc_jobs SET volume_label = 'X' WHERE id = 3"))
        real_verify(engine, metadata, tables)

    monkeypatch.setattr(mover, "verify", tampering_verify)
    report = _move(source, target)
    assert not report.ok
    assert [t.name for t in report.tables if not t.ok] == ["disc_jobs"]


class TestCli:
    def test_rejects_a_non_postgres_target(self, source, capsys):
        assert mover.main(["--sqlite", str(source), "--postgres", "sqlite:///x.db"]) == 2
        assert "postgresql://" in capsys.readouterr().err

    def test_missing_source_is_refused(self, tmp_path, capsys):
        code = mover.main(
            ["--sqlite", str(tmp_path / "nope.db"), "--postgres", "postgresql://u:p@127.0.0.1:1/d"]
        )
        assert code == 1
        assert "not found" in capsys.readouterr().err

    def test_report_lines(self, source, target):
        report = _move(source, target)
        lines = []
        mover._print_report(report, out=lines.append)
        assert lines[-1] == "RESULT: every table matches"
        assert any(line.startswith("disc_titles") and line.endswith("ok") for line in lines)
