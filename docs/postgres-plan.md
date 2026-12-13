# Postgres support: plan

Status: built on `feat/postgres`, not deployed. SQLite stays the default and the
only engine anything ships on until someone sets `DATABASE_URL` to a Postgres URL.

## Goal and non-goals

- Engram can run against Postgres 18 (asyncpg) with the same models, the same
  Alembic history and the same startup code, chosen by one setting.
- With the default SQLite URL nothing changes: same pragmas, same pool, same
  startup steps, same backup-before-migrate copy, same DDL.
- Not in scope: the two side caches (`~/.engram/cache/tmdb_cache.sqlite` in
  `app/matcher/tmdb_persistent_cache.py`, `~/.engram/cache/transcripts.sqlite` in
  `app/matcher/transcript_store.py`). They are throwaway caches with their own
  `sqlite3` code, they stay SQLite files on the pod's volume on both engines.

## Configuration surface

One setting, the one that already exists: `DATABASE_URL` (`Settings.database_url`
in `backend/app/config.py`).

- `sqlite+aiosqlite:///...` (default, unchanged).
- `postgresql+asyncpg://user:pass@host:5432/engram`. `postgresql://` and
  `postgres://` are accepted too and normalised to `+asyncpg`.
- The sync URL that Alembic and `config_service.get_config_sync()` need is
  derived from it: `sqlite+aiosqlite` -> `sqlite`, `postgresql+asyncpg` ->
  `postgresql+psycopg`. Today this is a `.replace("+aiosqlite", "")` in three
  places (`database.py`, `migrations/env.py`, `services/config_service.py`); it
  becomes one helper, `app/db_dialect.py:sync_url()`.
- Two new pool settings that only apply on Postgres: `DB_PG_POOL_SIZE` (10) and
  `DB_PG_MAX_OVERFLOW` (20). The SQLite pool (20 + 80) would open up to 100
  server connections, which is Postgres's default `max_connections`. On Postgres
  the engine also gets `pool_pre_ping=True` and `pool_recycle=1800`.

## What changes, and where

| Area | File | Change |
|---|---|---|
| URL and engine options by dialect | new `backend/app/db_dialect.py` | `normalize_url`, `sync_url`, `is_sqlite`, `is_postgres`, `async_engine_kwargs`, `sync_engine_kwargs`. |
| Portable schema details | new `backend/app/db_portable.py` | One pass over `SQLModel.metadata` at import (`app/models/__init__.py`) that changes nothing on SQLite and fixes three Postgres problems in the models: boolean `server_default=text("0"/"1")`, `server_default=text("(datetime('now'))")`, and 32-bit `INTEGER` for big values. Details under Risks. |
| Engine and session | `backend/app/database.py` | `connect_args` and the SQLite pragma hook only on SQLite; Postgres pool on Postgres. |
| Startup reconcilers | `backend/app/database.py` | `_add_missing_columns`, `_drop_extra_columns`, `_migrate_app_config`, `_get_actual_columns` use the SQLAlchemy inspector instead of `sqlite_master` and `PRAGMA table_info` (the inspector runs those same queries on SQLite). Default literals rendered per dialect. On Postgres each column drop runs in a savepoint so one failure does not abort the transaction. |
| Alembic self-heal | `backend/app/database.py:_upgrade_to_head_self_healing` | Also recognises Postgres's "column ... already exists" (`ProgrammingError`), not only SQLite's "duplicate column name". |
| Alembic env | `backend/migrations/env.py` | Uses `sync_url()`; accepts a connection passed in `config.attributes["connection"]` so the data-move tool can stamp a database other than `settings.database_url`. |
| Migration guards | `backend/app/migration_guards.py` | `add_column_if_missing` passes the column through the same portable pass; new `portable_columns()` for the guarded `op.create_table` calls. |
| Sync engine | `backend/app/services/config_service.py:_build_sync_engine` | `check_same_thread` and the pragma hook only on SQLite. |
| Backup before migrate | `backend/app/database_backup.py` | No change needed: it already returns early for any URL that is not a SQLite file. Pinned with a test. |
| Data move | new `backend/app/scripts/sqlite_to_postgres.py` | See below. |
| Dependencies | `backend/pyproject.toml`, `backend/uv.lock` | `asyncpg` (async driver) and `psycopg[binary]` (sync driver for Alembic and `get_config_sync`). Imported only when a Postgres URL is used, so the frozen Windows build does not bundle them. |

## Migrations on both engines

How Engram's Alembic history works today, which decides what "runs on both" means:

- The first revision (`d9cbecac097c`) is empty. A fresh database gets its tables
  from `SQLModel.metadata.create_all()` in `init_db()` and is then stamped at head.
  Revisions only ever run on databases that already have tables, and they are
  guarded (`app/migration_guards.py`) so they are no-ops when `create_all` or the
  reconcilers already did the work. Running the history on a truly empty database
  fails on SQLite too (the first `add_column` finds no `app_config` table); that is
  by design and stays that way.

So on Postgres the paths are the same as on SQLite:

1. Fresh database: `create_all` + `alembic stamp head` (what `init_db()` does and
   what the data-move tool does).
2. Existing database, new revision: startup runs `create_all`, the reconcilers,
   then `alembic upgrade`, one revision at a time.

What has to be fixed so path 2 works on Postgres for every existing revision, with
revision ids kept and SQLite behaviour unchanged:

- `257485de2655`: `UPDATE app_config SET enable_fingerprint_identification = 1`
  fails on a Postgres boolean. Becomes a typed `sa.update(...).values(True)`,
  which SQLite still receives as `1`.
- `01f4f5567376`, `0b510750d192`, `a4f1c8d20e93`, `e1f2a3b4c5d6`, `f6c2a9d4b8e1`:
  `op.create_table` with `server_default=sa.text("(datetime('now'))")` or a
  boolean `sa.text("0")`. Columns go through `portable_columns()`; SQLite DDL is
  byte-for-byte the same.
- Every `add_column_if_missing(..., sa.Boolean(), server_default=sa.text("0"))`:
  fixed once inside `add_column_if_missing`.

How it is proven:

- SQLite (runs here): the existing `tests/unit/test_migration_idempotency.py`
  already stamps a `create_all` database back and upgrades to head; it still
  passes. `tests/unit/test_db_portable.py` compiles every model table for SQLite
  with and without the portable pass (the pass records what it replaced) and
  asserts the DDL text is identical, and that `str(server_default.arg)` is
  unchanged for every column.
- Postgres DDL without a server (runs here): compile every table for the
  `postgresql` dialect and assert no `DEFAULT 0/1` on a `BOOLEAN`, no
  `datetime(`, and `BIGINT` where values can pass 2^31.
- Postgres server (opt-in, `ENGRAM_TEST_POSTGRES_URL`,
  `tests/unit/test_postgres_optin.py`): `create_all` + stamp head; stamp back to
  the baseline and `upgrade head` (every revision executes its guard and the one
  unguarded `UPDATE`); the same with some columns and a table really missing;
  `init_db()` twice; the reconcilers; an ORM round trip through asyncpg; the data
  move round trip including the sequence reset. Run on 2026-12-12 against a
  scratch Postgres 18.7: all pass (see "What has been tested").

## The one-off data move

`python -m app.scripts.sqlite_to_postgres --sqlite /config/engram.db --postgres postgresql://...`

Order:

1. Open the SQLite file read-only (`file:...?mode=ro`); the tool never opens it
   any other way. Engram must be stopped first so the file is not changing (the
   tool says so; on the pod this means scaling the deployment to 0).
2. Refuse unless the SQLite file is at the Alembic head this build knows. If it is
   behind, start the current Engram once on the SQLite file, then retry.
3. Refuse if the target has any rows in any Engram table, unless
   `--wipe-target` is given (then every Engram table is emptied first).
4. Create the schema the way `init_db()` would on a fresh database: `create_all`
   + `alembic stamp head`, in one transaction.
5. Preflight: find rows whose foreign key points at a missing parent (SQLite does
   not enforce foreign keys, Postgres does). Default: report them and stop.
   `--orphans fix` sets a nullable dangling key to NULL and skips a row whose
   non-null key dangles; every change is listed.
6. Copy every table in dependency order (`metadata.sorted_tables`), ordered by
   primary key, in batches (`--batch-size`, default 500), through the model types,
   so 0/1 become booleans, ISO strings become timestamps, blobs become `bytea`.
   Columns that exist in SQLite but not in the models are reported and skipped.
7. Reset every serial sequence to `max(id)`.
8. Verify per table: row count and a SHA-256 over every row (columns in model
   order, values in a canonical text form), computed from what was read from
   SQLite (after any `--orphans fix` change) and from what is read back out of
   Postgres. Any mismatch fails the run with a non-zero exit.

Rollback: the SQLite file is untouched. Point `DATABASE_URL` back at it (or remove
the override) and restart. Anything written to Postgres after the cut-over is not
carried back; the reverse move is not built.

## File-based features on Postgres

- Backup before migrate (`app/database_backup.py`): does nothing on Postgres (no
  file). Postgres backups become a `pg_dump` job (see cut-over).
- The `.version` marker next to the file: not written on Postgres. It only drives
  the backup above.
- Velero pre-backup hook (homelab, runs SQLite's online backup API on
  `/config/engram.db`): replace with a `pg_dump -Fc` hook (or CronJob) on the
  Engram Postgres, the same way the other apps' Postgres instances are backed up.
- Repair / "download database": there is no such route or UI in this fork today
  (searched `backend/app/api` and `frontend/src`). Nothing to change in the UI.
- The update check (`app/core/updater.py:_configured_data_paths`) adds the
  SQLite file's folder to the paths an update must not overwrite; with a Postgres
  URL it simply does not add one.

## Risks found (file:line on `homelab` at 2e733ec0)

| # | Where | Problem on Postgres | What this branch does |
|---|---|---|---|
| 1 | `app/database.py:36` | `connect_args={"check_same_thread": False}` is a SQLite-only argument; asyncpg rejects it. | Only on SQLite. |
| 2 | `app/database.py:67` | `PRAGMA` hook registered on every engine. | Only on SQLite. |
| 3 | `app/database.py:141`, `migrations/env.py:23`, `app/services/config_service.py:135` | Sync URL made by stripping `+aiosqlite`; a Postgres URL stays async and Alembic fails. | `sync_url()`. |
| 4 | `app/database.py:253,294,354,391,412` | `sqlite_master` and `PRAGMA table_info`. | Inspector; `SELECT *` column names from the result. |
| 5 | `app/database.py:274-275` | Boolean backfill rendered as `1`/`0`. | `true`/`false` on Postgres. |
| 6 | `app/database.py:316` | `DEFAULT {server_default.arg}` copies SQLite text into Postgres DDL. | Rendered per dialect. |
| 7 | `app/database.py:366-375` | A failed `DROP COLUMN` aborts the whole Postgres transaction. | Savepoint per drop on Postgres. |
| 8 | `app/database.py:216-219` | Self-heal only matches SQLite's message. | Also Postgres's. |
| 9 | `app/models/app_config.py` (about 35 columns, e.g. :58, :76), `models/show_ordering.py`, `models/disc_job.py:161` | Boolean `server_default=text("0"/"1")`: `create_all` fails on Postgres ("default is of type integer"). | Portable pass renders `false`/`true` on Postgres; SQLite DDL and `str(server_default.arg)` unchanged (existing tests read it). `disc_job.py:161` uses the string `"0"`, which Postgres accepts. |
| 10 | `app/models/fingerprint.py` (three `queued_at` columns) and five revisions | `server_default=text("(datetime('now'))")` is a SQLite function. | Renders `CURRENT_TIMESTAMP` on Postgres for the models' `TIMESTAMPTZ` columns, `timezone('utc', now())` for a revision's plain `sa.DateTime()`. |
| 11 | `app/models/disc_job.py:339` `file_size_bytes`, and every other `int` | SQLite `INTEGER` is 64-bit, Postgres `INTEGER` is 32-bit: a 30 GB title overflows. | Non-key `Integer` columns get a `BIGINT` variant on Postgres (keys stay `INTEGER`, so SQLite's rowid alias is untouched). |
| 12 | Every `datetime` field (e.g. `models/rip_sample.py`, `history_edit.py`, `disc_job.py`) | Feared: aware values into `TIMESTAMP WITHOUT TIME ZONE`, which asyncpg refuses. Found: the locked SQLModel 0.0.50 already types them as `UTCDateTime` (`DateTime(timezone=True)`, aware in, aware UTC out), so Postgres gets `TIMESTAMPTZ` and SQLite keeps storing naive UTC. | Nothing needed. Revisions' plain `sa.DateTime()` columns would be `TIMESTAMP` on Postgres, but they only run when a column is missing, and the reconcilers (which use the model types) run first. |
| 13 | `migrations/versions/257485de2655...py:21` | `= 1` on a boolean. | Typed update. |
| 14 | 60 of 66 `select(DiscTitle)` and about 26 `select(DiscJob)` have no `ORDER BY` (e.g. `app/api/routes.py:1493,1513,4818,5002,5983`, most of `services/job_manager.py`, `identification_coordinator.py`, `finalization_coordinator.py`) | SQLite returns rowid order in practice; Postgres returns heap order, which changes after an `UPDATE`. Anything that assumes title order without sorting may behave differently. | Not changed here (too wide for a branch that must not change SQLite). Listed as the main follow-up; the screens that show titles already sort (`routes.py:864,1053,1410`). |
| 15 | Whole app | asyncpg is strict about Python types: a `float` into an `INTEGER` column or an `int` into a `VARCHAR` raises, where SQLite stores anything. | Not found by grep; only the opt-in tests and a real run would show it. |
| 16 | `app/config.py:72-73` | Pool 20 + 80 = up to 100 Postgres connections. | Separate Postgres pool settings (10 + 20). Matching fans out 100+ coroutines; on Postgres they queue for a connection (30 s timeout) instead of queueing on SQLite's write lock. Watch for `QueuePool` timeouts. |
| 17 | Concurrency | SQLite serialises all writers; Postgres runs them concurrently at READ COMMITTED. Read-modify-write code that relied on one writer at a time (e.g. job state updates from several coroutines) can now interleave. Long-held sessions also hold row locks. | Not changed. No `BEGIN IMMEDIATE`, `with_for_update` or `INSERT OR ...` exists on the main database paths; `INSERT OR REPLACE` exists only in the TMDB side cache (`app/matcher/coverage_tracker.py:180`), which stays SQLite. |
| 18 | SQLite foreign keys are not enforced | Orphan rows in the SQLite file fail on insert into Postgres. | Data-move preflight (`--orphans`). |
| 19 | `app/models/disc_job.py:144,147` | `server_default` given as a plain string (`"0.0"`, `"'heuristic'"`) is quoted by `create_all`, so `'heuristic'` becomes the 11-character value `'heuristic'` with quotes, on SQLite too. | Existing behaviour, left as is (both engines behave the same). |

Checked and fine: `ilike` (`routes.py:638-646`) is case-insensitive on both;
`func.length` on a blob works on `bytea`; `func.coalesce`, `func.count`,
`func.max` are portable; no `json_extract`, `strftime`, `GLOB`, `rowid` or
`AUTOINCREMENT` in `backend/app` or the migrations; enums are stored as plain
strings (`StrEnum` into `AutoString`), so no native enum types; `LargeBinary`
becomes `bytea`; the `IN (...)` batching in `history_edit_routes.py:484` is
harmless on Postgres.

## What has been tested

No Postgres is installed on the development machine; on 2026-12-12 a scratch
Postgres 18.7 (postgres:18.7-alpine, database `engram_test`) was made available
through a port-forward, and everything below ran against it.

- `tests/unit/test_postgres_optin.py` (`ENGRAM_TEST_POSTGRES_URL`): fresh
  `create_all` + stamp; every revision from the baseline to head, also with
  columns and a table really missing; `init_db()` twice; the reconcilers
  (missing column re-added as `BIGINT DEFAULT 0`, obsolete columns dropped, the
  app_config row kept); an asyncpg ORM round trip (40 GB size, blob, boolean,
  aware datetime); the data move from a SQLite file with rows in every table
  (orphans refused, then fixed; non-empty target refused; `--wipe-target`; every
  serial sequence checked with `nextval`; source file unchanged; the CLI with
  the password hidden); the WAL refusal. 9 passed.
- `tests/postgres/` (`ENGRAM_TEST_POSTGRES_URL`, run in its own pytest process):
  the real FastAPI app in-process, no lifespan, no port, no subprocess:
  `init_db()` twice, `/api/config` read and update, two simulated discs, `/api/jobs`,
  job detail, review plan, rip stats, the note, `/api/jobs/history`,
  `/api/jobs/stats`, `/api/dashboard/discs`, history detail, drift and spot
  checks, the Jellyfin link, library gaps, preferences. The same scenario on a
  SQLite file gives byte-identical responses (timestamps and temp paths blanked;
  `ENGRAM_TEST_SNAPSHOT` writes them), including after a title row was updated,
  which moves it in Postgres's heap.
- Existing unit tests on Postgres (`ENGRAM_TEST_UNIT_POSTGRES_URL` switches the
  unit tests' database from in-memory SQLite to Postgres): 25 DB-heavy files
  that start no subprocess (routes for dashboard, history, config, config
  transfer, episode ordering, library gaps, Jellyfin, review sources; prior
  rips, alternate versions, namespaces, match language, runtime warning,
  destination preview, always-review, simulation skip, skip-rip, re-identify,
  retractions, headless seed, rip only missing, art routes). 1 failure, in a
  test's own cleanup (below); everything else passed.
- SQLite: the existing migration, backup, pool, config and reconciler tests and
  the new portable/dialect/data-move tests, with and without the drivers
  installed.

Found on Postgres: foreign keys are enforced there and never on SQLite (the app
sets no `foreign_keys` pragma). The only failure in the unit runs was a test's
own cleanup deleting `disc_jobs` with `rip_samples` still pointing at it (fixed
in the test). In the app, two places can now fail where SQLite leaves orphans:
`identification_coordinator.py` deletes a job's `disc_titles` on a (re)scan
while `fingerprint_contributions.title_id` may still point at them (only on a
re-scan of a job that already has contributions), and the debug-only
`/api/simulate/reset-all-jobs` does not clear `history_edits` or
`fingerprint_contributions` first. Not changed: any fix changes what SQLite
does too (see open question 8). The data move refuses existing orphans unless
`--orphans fix`.

Not yet proven: the matching, ripping and organizing pipeline on Postgres
(those paths start MakeMKV, ffmpeg or ffprobe and were not run), behaviour
under concurrent load (pool size, interleaved writers), and the move on the
real production file.

## Cut-over in the homelab (when it is time; not tonight)

1. Postgres for Engram: one more small instance like the other apps', Postgres
   18, database `engram`, owner `engram`.
2. Secret `engram-db` with `DATABASE_URL=postgresql+asyncpg://engram:...@engram-postgres:5432/engram`.
   Do not set it on the deployment yet.
3. Run the opt-in tests (`tests/unit/test_postgres_optin.py`, `tests/postgres`)
   once against a scratch database on that server.
4. Build and roll out the image from this branch with the SQLite URL still in
   place; confirm nothing changed (it should be a no-op).
5. Wait until Engram is idle; scale the deployment to 0.
6. Take a normal Velero backup (or copy `/config/engram.db` via the existing
   hook) so there is a known-good SQLite copy.
7. Run the data move as a one-off Job with the same image and the `/config`
   volume mounted read-only:
   `python -m app.scripts.sqlite_to_postgres --sqlite /config/engram.db --postgres "$DATABASE_URL"`.
   It must end with every table "ok"; if it does not, stop here.
8. Add `DATABASE_URL` from the secret to the deployment; scale to 1. Check the
   dashboard, History, settings (API keys present), a rip graph.
9. Replace the SQLite Velero hook with a `pg_dump` hook on the Engram Postgres.
   Keep `/config/engram.db` (and its last backup) for a few weeks.

Rollback at any point: remove `DATABASE_URL` from the deployment (back to the
SQLite file, which the move never touched) and restart. Data written while on
Postgres stays in Postgres.

## Open questions for the user

1. Is a second driver acceptable? This plan uses asyncpg for the app and psycopg
   for the sync paths (Alembic, `get_config_sync`). psycopg 3 alone can do both
   (`postgresql+psycopg://` works async), which would be one dependency instead
   of two, but you asked for asyncpg.
2. Should `asyncpg`/`psycopg` be regular dependencies (as built: the Docker image
   gets them with no Dockerfile change) or an optional `postgres` extra (smaller
   for Windows users, but the Dockerfile's `uv sync` needs `--extra postgres`)?
3. Where should the Postgres pool sit? 10 + 20 is a guess for one pod against a
   small instance; the old SQLite pool was 20 + 80.
4. Do you want the `ORDER BY` audit (risk 14) done before the switch? The API
   responses exercised so far come out identical on both engines, but the
   pipeline's internal queries (`job_manager.py`, the coordinators) were not
   exercised on Postgres.
7. Before the switch, do you want a run of the real pipeline on Postgres (a
   simulated rip with matching on a dev machine, or one real disc right after
   the cut-over with the SQLite file kept for rollback)?
5. Is the SQLite file at `/config/engram.db` (your note) or
   `/config/.engram/engram.db` (the image default)? The cut-over Job needs the
   right path.
6. After the switch, is a `pg_dump` CronJob to the same backup target fine, or do
   you want a Velero hook like the other Postgres apps use?
8. Foreign keys: on a re-scan of a job that already has fingerprint
   contributions, should those rows be deleted, detached (`title_id` set to
   NULL) or should the re-scan keep the old titles? Today SQLite leaves them
   pointing at deleted titles; Postgres would refuse the re-scan.
