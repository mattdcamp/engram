"""add AI identity suggestion and its setting

Revision ID: e8b4f2a6c9d1
Revises: d5a8c3e1f7b2
Create Date: 2026-12-11 23:30:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "e8b4f2a6c9d1"
down_revision: str | Sequence[str] | None = "d5a8c3e1f7b2"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing("disc_jobs", sa.Column("ai_identity_json", sa.Text(), nullable=True))
    add_column_if_missing(
        "app_config",
        sa.Column(
            "ai_identity_suggestions",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("app_config", "ai_identity_suggestions")
    op.drop_column("disc_jobs", "ai_identity_json")
