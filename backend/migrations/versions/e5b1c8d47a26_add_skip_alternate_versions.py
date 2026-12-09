"""add skip_alternate_versions setting

Revision ID: e5b1c8d47a26
Revises: c7d2f4b85a19
Create Date: 2026-12-09 20:30:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "e5b1c8d47a26"
down_revision: str | Sequence[str] | None = "c7d2f4b85a19"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column(
            "skip_alternate_versions", sa.Boolean(), nullable=False, server_default=sa.text("0")
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "skip_alternate_versions")
