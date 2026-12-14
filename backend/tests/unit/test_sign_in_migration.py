"""The sign-in revision (d7f3b1e9a5c2) on a throwaway SQLite file.

Upgrades from the revision before it, checks the columns and table it adds and
their defaults, downgrades, and upgrades again over a schema create_all() has
already brought up to date (what init_db() leaves for a pending revision).
"""

import importlib

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlmodel import SQLModel

REV = "d7f3b1e9a5c2"
DOWN = "b3d7f1a9c5e2"
AUTH_COLUMNS = {
    "auth_enabled",
    "auth_issuer",
    "auth_client_id",
    "auth_client_secret",
    "auth_allowed_groups",
    "auth_admin_groups",
    "auth_groups_claim",
    "auth_scopes",
    "auth_session_hours",
    "auth_public_base_url",
    "auth_trusted_networks",
    "auth_session_secret",
}


@pytest.fixture
def alembic_db(tmp_path):
    from alembic.config import Config

    import app.database as db_mod

    importlib.import_module("app.models")
    db_path = tmp_path / "sign-in.db"
    engine = create_engine(f"sqlite:///{db_path}")
    original_url = db_mod.settings.database_url
    db_mod.settings.database_url = f"sqlite+aiosqlite:///{db_path}"
    try:
        SQLModel.metadata.create_all(engine)
        yield Config(str(db_mod._ALEMBIC_INI)), engine
    finally:
        db_mod.settings.database_url = original_url
        engine.dispose()


def _columns(engine, table):
    with engine.connect() as conn:
        return {c["name"] for c in inspect(conn).get_columns(table)}


def _tables(engine):
    with engine.connect() as conn:
        return set(inspect(conn).get_table_names())


def test_chains_onto_the_box_sets_revision():
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    import app.database as db_mod

    script = ScriptDirectory.from_config(Config(str(db_mod._ALEMBIC_INI)))
    assert script.get_revision(REV).down_revision == DOWN
    # Later migrations chain on top; what matters is that the history has one head.
    assert len(script.get_heads()) == 1


def test_downgrade_then_upgrade(alembic_db):
    from alembic import command

    cfg, engine = alembic_db
    command.stamp(cfg, REV)

    command.downgrade(cfg, DOWN)
    assert not AUTH_COLUMNS & _columns(engine, "app_config")
    assert "auth_sessions" not in _tables(engine)

    # A config row from before sign-in existed gets the defaults.
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM app_config"))
        cols = [
            c["name"]
            for c in inspect(conn).get_columns("app_config")
            if not c["nullable"] and c["default"] is None and c["name"] != "id"
        ]
        values = ", ".join("0" for _ in cols)
        conn.execute(text(f"INSERT INTO app_config ({', '.join(cols)}) VALUES ({values})"))

    command.upgrade(cfg, REV)
    assert AUTH_COLUMNS <= _columns(engine, "app_config")
    assert "auth_sessions" in _tables(engine)
    with engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT auth_enabled, auth_groups_claim, auth_scopes, auth_session_hours, "
                "auth_issuer, auth_session_secret FROM app_config"
            )
        ).one()
    assert tuple(row) == (0, "groups", "openid profile email", 168, "", "")


def test_upgrade_over_current_schema_is_a_no_op(alembic_db):
    from alembic import command

    cfg, engine = alembic_db
    command.stamp(cfg, DOWN)
    command.upgrade(cfg, REV)  # everything already exists: must not fail
    assert AUTH_COLUMNS <= _columns(engine, "app_config")
