"""add movie runtime warning and its setting

Revision ID: d5a8c3e1f7b2
Revises: c3f8a2d6e9b1
Create Date: 2026-12-11 22:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "d5a8c3e1f7b2"
down_revision: str | Sequence[str] | None = "c3f8a2d6e9b1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing("disc_jobs", sa.Column("runtime_warning", sa.Text(), nullable=True))
    add_column_if_missing(
        "app_config",
        sa.Column(
            "warn_movie_runtime_mismatch",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "warn_movie_runtime_mismatch")
    op.drop_column("disc_jobs", "runtime_warning")
