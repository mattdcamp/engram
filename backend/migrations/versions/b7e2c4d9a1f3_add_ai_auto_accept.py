"""add ai_auto_accept setting

Revision ID: b7e2c4d9a1f3
Revises: a9d3e6f1c2b4
Create Date: 2026-12-09 23:40:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "b7e2c4d9a1f3"
down_revision: str | Sequence[str] | None = "a9d3e6f1c2b4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column(
            "ai_auto_accept", sa.Boolean(), nullable=False, server_default=sa.text("0")
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "ai_auto_accept")
