"""Point the whole app at a test database before anything imports it.

This directory runs the real FastAPI app in-process (no server, no port, no
subprocess) against ``ENGRAM_TEST_POSTGRES_URL``. ``app.database`` builds its
engine from ``DATABASE_URL`` at import, so the variable must be set before the
first ``import app...``; run this directory on its own:

    ENGRAM_TEST_POSTGRES_URL=postgresql://... uv run pytest tests/postgres

``ENGRAM_TEST_APP_DATABASE_URL`` runs the same scenario on another database
instead (for example a scratch SQLite file, to diff the responses the scenario
writes to ``ENGRAM_TEST_SNAPSHOT``).

Every Engram table in the target database is dropped and recreated.
"""

import os
import sys

TARGET_URL = os.environ.get("ENGRAM_TEST_APP_DATABASE_URL") or os.environ.get(
    "ENGRAM_TEST_POSTGRES_URL", ""
)

if TARGET_URL:
    if "app.config" in sys.modules:
        raise RuntimeError(
            "tests/postgres must run in its own pytest process: app.config was already "
            "imported with another DATABASE_URL"
        )
    os.environ["DATABASE_URL"] = TARGET_URL
