"""add jellyfin_order_collections: number the movies in Jellyfin's collections

Revision ID: a6d1c8f3e2b7
Revises: f2b7d4a9c6e1
Create Date: 2026-12-20 22:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "a6d1c8f3e2b7"
down_revision: str | Sequence[str] | None = "f2b7d4a9c6e1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema. Off by default."""
    add_column_if_missing(
        "app_config",
        sa.Column(
            "jellyfin_order_collections",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )


def downgrade() -> None:
    """Downgrade schema."""
    with op.batch_alter_table("app_config", schema=None) as batch_op:
        batch_op.drop_column("jellyfin_order_collections")
