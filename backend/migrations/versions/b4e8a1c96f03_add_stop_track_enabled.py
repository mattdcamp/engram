"""add stop_track_enabled setting

Revision ID: b4e8a1c96f03
Revises: a91c5e37d2f6
Create Date: 2026-12-06 22:30:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "b4e8a1c96f03"
down_revision: str | Sequence[str] | None = "a91c5e37d2f6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("stop_track_enabled", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "stop_track_enabled")
