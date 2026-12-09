"""add disc episode range and its setting

Revision ID: c3f8a2d6e9b1
Revises: b7e2c4d9a1f3
Create Date: 2026-12-10 01:20:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "c3f8a2d6e9b1"
down_revision: str | Sequence[str] | None = "b7e2c4d9a1f3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing("disc_jobs", sa.Column("disc_episodes_json", sa.Text(), nullable=True))
    add_column_if_missing(
        "app_config",
        sa.Column(
            "disc_episode_entry", sa.Boolean(), nullable=False, server_default=sa.text("0")
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "disc_episode_entry")
    op.drop_column("disc_jobs", "disc_episodes_json")
