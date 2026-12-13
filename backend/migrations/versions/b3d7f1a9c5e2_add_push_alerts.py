"""add alerts on a phone (Web Push): settings, devices and the server's key pair

Revision ID: b3d7f1a9c5e2
Revises: b0c5e7a1d3f9
Create Date: 2026-12-12 23:30:00.000000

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
revision: str = "b3d7f1a9c5e2"
down_revision: str | Sequence[str] | None = "b0c5e7a1d3f9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("push_enabled", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )
    for column in ("push_notify_review", "push_notify_completed", "push_notify_failed"):
        add_column_if_missing(
            "app_config",
            sa.Column(column, sa.Boolean(), nullable=False, server_default=sa.text("1")),
        )
    # create_all() in init_db() makes these tables (from the models) before
    # Alembic runs, so only create them on a DB that lacks them.
    if not table_exists("push_vapid_keys"):
        op.create_table(
            "push_vapid_keys",
            *portable_columns(
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("public_key", sa.String(), nullable=False),
                sa.Column("private_key_pem", sa.String(), nullable=False),
                sa.Column("created_at", sa.DateTime(), nullable=False),
            ),
        )
    if not table_exists("push_devices"):
        op.create_table(
            "push_devices",
            *portable_columns(
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("endpoint", sa.String(), nullable=False),
                sa.Column("p256dh", sa.String(), nullable=False),
                sa.Column("auth", sa.String(), nullable=False),
                sa.Column("label", sa.String(), nullable=False),
                sa.Column("created_at", sa.DateTime(), nullable=False),
                sa.Column("last_success_at", sa.DateTime(), nullable=True),
                sa.Column("last_failure_at", sa.DateTime(), nullable=True),
                sa.Column(
                    "consecutive_failures",
                    sa.Integer(),
                    nullable=False,
                    server_default=sa.text("0"),
                ),
            ),
        )
    if not index_exists("push_devices", "ix_push_devices_endpoint"):
        op.create_index("ix_push_devices_endpoint", "push_devices", ["endpoint"], unique=True)


def downgrade() -> None:
    """Downgrade schema."""
    if table_exists("push_devices"):
        op.drop_table("push_devices")
    if table_exists("push_vapid_keys"):
        op.drop_table("push_vapid_keys")
    for column in (
        "push_notify_failed",
        "push_notify_completed",
        "push_notify_review",
        "push_enabled",
    ):
        drop_column_if_exists("app_config", column)
