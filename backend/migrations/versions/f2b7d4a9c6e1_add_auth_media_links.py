"""add media player links for sign-in (auth_media_links)

Revision ID: f2b7d4a9c6e1
Revises: e4a8c2f6b1d3
Create Date: 2026-12-13 18:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa

from app.migration_guards import add_column_if_missing, drop_column_if_exists

# revision identifiers, used by Alembic.
revision: str = "f2b7d4a9c6e1"
down_revision: str | Sequence[str] | None = "e4a8c2f6b1d3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("auth_media_links", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )


def downgrade() -> None:
    """Downgrade schema."""
    drop_column_if_exists("app_config", "auth_media_links")
