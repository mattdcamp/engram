"""add rip samples: a rip's speeds over time

Revision ID: c8d2e5f1a7b3
Revises: a4e7c1d9b3f5
Create Date: 2026-12-12 18:00:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import index_exists, portable_columns, table_exists

# revision identifiers, used by Alembic.
revision: str = "c8d2e5f1a7b3"
down_revision: str | Sequence[str] | None = "a4e7c1d9b3f5"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    # create_all() in init_db() makes this table (from the model) before
    # Alembic runs, so only create it on a DB that lacks it.
    if not table_exists("rip_samples"):
        op.create_table(
            "rip_samples",
            *portable_columns(
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("job_id", sa.Integer(), sa.ForeignKey("disc_jobs.id"), nullable=False),
                sa.Column("recorded_at", sa.DateTime(), nullable=False),
                sa.Column("elapsed_s", sa.Float(), nullable=False),
                sa.Column("phase", sa.String(), nullable=False, server_default="rip"),
                sa.Column("title_id", sa.Integer(), nullable=True),
                sa.Column("rip_bps", sa.Float(), nullable=True),
                sa.Column("read_bps", sa.Float(), nullable=True),
                sa.Column("write_bps", sa.Float(), nullable=True),
                sa.Column("net_rx_bps", sa.Float(), nullable=True),
                sa.Column("net_tx_bps", sa.Float(), nullable=True),
                sa.Column("progress", sa.Float(), nullable=True),
            ),
        )
    if not index_exists("rip_samples", "ix_rip_samples_job_id"):
        op.create_index("ix_rip_samples_job_id", "rip_samples", ["job_id"])


def downgrade() -> None:
    """Downgrade schema."""
    if table_exists("rip_samples"):
        op.drop_table("rip_samples")
