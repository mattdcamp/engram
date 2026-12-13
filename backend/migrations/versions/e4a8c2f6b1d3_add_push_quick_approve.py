"""add quick approve from the review alert (push_quick_approve)

Revision ID: e4a8c2f6b1d3
Revises: d7f3b1e9a5c2
Create Date: 2026-12-13 12:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa

from app.migration_guards import add_column_if_missing, drop_column_if_exists

# revision identifiers, used by Alembic.
revision: str = "e4a8c2f6b1d3"
down_revision: str | Sequence[str] | None = "d7f3b1e9a5c2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("push_quick_approve", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )


def downgrade() -> None:
    """Downgrade schema."""
    drop_column_if_exists("app_config", "push_quick_approve")
