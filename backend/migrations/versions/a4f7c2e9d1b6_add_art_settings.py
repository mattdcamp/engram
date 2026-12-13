"""add artwork and collection settings

Revision ID: a4f7c2e9d1b6
Revises: f8e2b4c6d1a3
Create Date: 2026-12-12 00:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import add_column_if_missing

# revision identifiers, used by Alembic.
revision: str = "a4f7c2e9d1b6"
down_revision: str | Sequence[str] | None = "f8e2b4c6d1a3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "app_config",
        sa.Column("fanart_api_key", sa.String(), nullable=False, server_default=sa.text("''")),
    )
    add_column_if_missing(
        "app_config",
        sa.Column(
            "art_write_collection_on_add",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("0"),
        ),
    )
    add_column_if_missing(
        "app_config",
        sa.Column("art_fetch_on_add", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )


def downgrade() -> None:
    """Downgrade schema."""
    with op.batch_alter_table("app_config", schema=None) as batch_op:
        batch_op.drop_column("art_fetch_on_add")
        batch_op.drop_column("art_write_collection_on_add")
        batch_op.drop_column("fanart_api_key")
