"""add history edits, removal from history, and Engram's own choices

Revision ID: f6c2a9d4b8e1
Revises: f2c6d1a9e4b7
Create Date: 2026-12-11 23:55:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from app.migration_guards import (
    add_column_if_missing,
    drop_column_if_exists,
    index_exists,
    portable_columns,
    table_exists,
)

# revision identifiers, used by Alembic.
revision: str = "f6c2a9d4b8e1"
down_revision: str | Sequence[str] | None = "f2c6d1a9e4b7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    add_column_if_missing(
        "disc_jobs", sa.Column("history_removed_at", sa.DateTime(), nullable=True)
    )
    add_column_if_missing("disc_jobs", sa.Column("auto_identity_json", sa.Text(), nullable=True))
    add_column_if_missing("disc_titles", sa.Column("auto_choice_json", sa.Text(), nullable=True))
    # create_all() in init_db() makes this table (from the model) before
    # Alembic runs, so only create it on a DB that lacks it.
    if not table_exists("history_edits"):
        op.create_table(
            "history_edits",
            *portable_columns(
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("job_id", sa.Integer(), sa.ForeignKey("disc_jobs.id"), nullable=False),
                sa.Column("title_id", sa.Integer(), nullable=True),
                sa.Column("kind", sa.String(), nullable=False),
                sa.Column("summary", sa.String(), nullable=False),
                sa.Column("before_json", sa.String(), nullable=False),
                sa.Column("after_json", sa.String(), nullable=False),
                sa.Column("moves_json", sa.String(), nullable=False, server_default="[]"),
                sa.Column("record_only", sa.Boolean(), nullable=False, server_default=sa.text("0")),
                sa.Column("created_at", sa.DateTime(), nullable=False),
            ),
        )
    if not index_exists("history_edits", "ix_history_edits_job_id"):
        op.create_index("ix_history_edits_job_id", "history_edits", ["job_id"])


def downgrade() -> None:
    """Downgrade schema."""
    if table_exists("history_edits"):
        op.drop_table("history_edits")
    drop_column_if_exists("disc_titles", "auto_choice_json")
    drop_column_if_exists("disc_jobs", "auto_identity_json")
    drop_column_if_exists("disc_jobs", "history_removed_at")
