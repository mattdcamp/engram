"""add rip_only_missing setting

Revision ID: f8e2b4c6d1a3
Revises: d9a3f6b2c8e1
Create Date: 2026-12-12 21:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "f8e2b4c6d1a3"
down_revision: str | Sequence[str] | None = "d9a3f6b2c8e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("rip_only_missing", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "rip_only_missing")
