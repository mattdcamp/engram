"""add a note to a disc

Revision ID: a4e7c1d9b3f5
Revises: f6c2a9d4b8e1
Create Date: 2026-12-12 13:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa

from app.migration_guards import add_column_if_missing, drop_column_if_exists

# revision identifiers, used by Alembic.
revision: str = "a4e7c1d9b3f5"
down_revision: str | Sequence[str] | None = "f6c2a9d4b8e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing("disc_jobs", sa.Column("note", sa.Text(), nullable=True))


def downgrade() -> None:
    """Downgrade schema."""
    drop_column_if_exists("disc_jobs", "note")
