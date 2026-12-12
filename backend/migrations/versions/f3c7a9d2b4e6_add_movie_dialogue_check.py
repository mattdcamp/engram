"""add movie dialogue check and its setting

Revision ID: f3c7a9d2b4e6
Revises: e8b4f2a6c9d1
Create Date: 2026-12-12 01:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "f3c7a9d2b4e6"
down_revision: str | Sequence[str] | None = "e8b4f2a6c9d1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing("disc_jobs", sa.Column("dialogue_check_json", sa.Text(), nullable=True))
    add_column_if_missing(
        "app_config",
        sa.Column(
            "movie_dialogue_check",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "movie_dialogue_check")
    op.drop_column("disc_jobs", "dialogue_check_json")
