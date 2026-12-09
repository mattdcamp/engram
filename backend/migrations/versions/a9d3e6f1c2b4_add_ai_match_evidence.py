"""add ai_match_evidence setting

Revision ID: a9d3e6f1c2b4
Revises: e5b1c8d47a26
Create Date: 2026-12-09 22:10:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "a9d3e6f1c2b4"
down_revision: str | Sequence[str] | None = "e5b1c8d47a26"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column(
            "ai_match_evidence", sa.Boolean(), nullable=False, server_default=sa.text("0")
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "ai_match_evidence")
