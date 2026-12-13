"""add ui_preferences table

Revision ID: f2c6d1a9e4b7
Revises: f3c7a9d2b4e6
Create Date: 2026-12-11 23:50:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import portable_columns, table_exists

# revision identifiers, used by Alembic.
revision: str = "f2c6d1a9e4b7"
down_revision: str | Sequence[str] | None = "f3c7a9d2b4e6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    # create_all() in init_db() makes this table from the UiPreference model
    # before Alembic runs, so only create it on a database that lacks it.
    if not table_exists("ui_preferences"):
        op.create_table(
            "ui_preferences",
            *portable_columns(
                sa.Column("key", sa.String(), primary_key=True),
                sa.Column("value", sa.String(), nullable=False),
                sa.Column("updated_at", sa.DateTime(), nullable=False),
            ),
        )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_table("ui_preferences")
