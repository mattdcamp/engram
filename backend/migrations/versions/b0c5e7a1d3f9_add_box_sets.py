"""add box sets: a show or set of films ripped disc after disc

Revision ID: b0c5e7a1d3f9
Revises: a4f7c2e9d1b6
Create Date: 2026-12-12 20:00:00.000000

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
revision: str = "b0c5e7a1d3f9"
down_revision: str | Sequence[str] | None = "a4f7c2e9d1b6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    # create_all() in init_db() makes the table (from the model) before Alembic
    # runs, so only create it on a DB that lacks it.
    if not table_exists("box_sets"):
        op.create_table(
            "box_sets",
            *portable_columns(
                sa.Column("id", sa.Integer(), primary_key=True),
                sa.Column("kind", sa.String(), nullable=False),
                sa.Column("name", sa.String(), nullable=False),
                sa.Column("tmdb_id", sa.Integer(), nullable=True),
                sa.Column("year", sa.Integer(), nullable=True),
                sa.Column("poster_path", sa.String(), nullable=True),
                sa.Column("season_first", sa.Integer(), nullable=True),
                sa.Column("season_last", sa.Integer(), nullable=True),
                sa.Column("movies_json", sa.Text(), nullable=True),
                sa.Column("started_at", sa.DateTime(), nullable=False),
                sa.Column("finished_at", sa.DateTime(), nullable=True),
            ),
        )
    if not index_exists("box_sets", "ix_box_sets_finished_at"):
        op.create_index("ix_box_sets_finished_at", "box_sets", ["finished_at"])

    add_column_if_missing("disc_jobs", sa.Column("box_set_id", sa.Integer(), nullable=True))
    add_column_if_missing("disc_jobs", sa.Column("box_set_json", sa.Text(), nullable=True))
    if not index_exists("disc_jobs", "ix_disc_jobs_box_set_id"):
        op.create_index("ix_disc_jobs_box_set_id", "disc_jobs", ["box_set_id"])


def downgrade() -> None:
    """Downgrade schema."""
    if index_exists("disc_jobs", "ix_disc_jobs_box_set_id"):
        op.drop_index("ix_disc_jobs_box_set_id", table_name="disc_jobs")
    drop_column_if_exists("disc_jobs", "box_set_json")
    drop_column_if_exists("disc_jobs", "box_set_id")
    if table_exists("box_sets"):
        op.drop_table("box_sets")
