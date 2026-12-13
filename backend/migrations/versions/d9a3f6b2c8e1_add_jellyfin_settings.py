"""add Jellyfin settings: server address, API key, link address, scan after add

Revision ID: d9a3f6b2c8e1
Revises: c8d2e5f1a7b3
Create Date: 2026-12-12 20:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "d9a3f6b2c8e1"
down_revision: str | Sequence[str] | None = "c8d2e5f1a7b3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema. Every default leaves the feature off."""
    for name in ("jellyfin_url", "jellyfin_api_key", "jellyfin_public_url"):
        add_column_if_missing(
            "app_config",
            sa.Column(name, sa.String(), nullable=False, server_default=sa.text("''")),
        )
    add_column_if_missing(
        "app_config",
        sa.Column(
            "jellyfin_scan_after_add",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    with op.batch_alter_table("app_config", schema=None) as batch_op:
        batch_op.drop_column("jellyfin_scan_after_add")
        batch_op.drop_column("jellyfin_public_url")
        batch_op.drop_column("jellyfin_api_key")
        batch_op.drop_column("jellyfin_url")
