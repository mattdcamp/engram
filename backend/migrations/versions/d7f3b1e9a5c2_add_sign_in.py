"""add built-in sign-in: OpenID Connect settings and browser sessions

Revision ID: d7f3b1e9a5c2
Revises: b3d7f1a9c5e2
Create Date: 2026-12-12 21:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import (
    add_column_if_missing,
    drop_column_if_exists,
    index_exists,
    portable_columns,
    table_exists,
)

# revision identifiers, used by Alembic.
revision: str = "d7f3b1e9a5c2"
down_revision: str | Sequence[str] | None = "b3d7f1a9c5e2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_STRING_COLUMNS = (
    "auth_issuer",
    "auth_client_id",
    "auth_client_secret",
    "auth_allowed_groups",
    "auth_admin_groups",
    "auth_public_base_url",
    "auth_trusted_networks",
    "auth_session_secret",
)


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("auth_enabled", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )
    for name in _STRING_COLUMNS:
        add_column_if_missing(
            "app_config", sa.Column(name, sa.String(), nullable=False, server_default="")
        )
    add_column_if_missing(
        "app_config",
        sa.Column("auth_groups_claim", sa.String(), nullable=False, server_default="groups"),
    )
    add_column_if_missing(
        "app_config",
        sa.Column(
            "auth_scopes", sa.String(), nullable=False, server_default="openid profile email"
        ),
    )
    add_column_if_missing(
        "app_config",
        sa.Column("auth_session_hours", sa.Integer(), nullable=False, server_default="168"),
    )
    # create_all() in init_db() makes this table (from the model) before
    # Alembic runs, so only create it on a DB that lacks it.
    if not table_exists("auth_sessions"):
        op.create_table(
            "auth_sessions",
            *portable_columns(
                sa.Column("id_hash", sa.String(), primary_key=True),
                sa.Column("subject", sa.String(), nullable=False),
                sa.Column("name", sa.String(), nullable=False, server_default=""),
                sa.Column("email", sa.String(), nullable=False, server_default=""),
                sa.Column("groups_json", sa.String(), nullable=False, server_default="[]"),
                sa.Column("id_token", sa.Text(), nullable=True),
                sa.Column("provider_key", sa.String(), nullable=False, server_default=""),
                sa.Column("created_at", sa.DateTime(), nullable=False),
                sa.Column("expires_at", sa.DateTime(), nullable=False),
            ),
        )
    if not index_exists("auth_sessions", "ix_auth_sessions_expires_at"):
        op.create_index("ix_auth_sessions_expires_at", "auth_sessions", ["expires_at"])


def downgrade() -> None:
    """Downgrade schema."""
    if table_exists("auth_sessions"):
        op.drop_table("auth_sessions")
    for name in (
        "auth_session_hours",
        "auth_scopes",
        "auth_groups_claim",
        *reversed(_STRING_COLUMNS),
        "auth_enabled",
    ):
        drop_column_if_exists("app_config", name)
