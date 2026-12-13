"""enable fingerprint identification default on

Revision ID: 257485de2655
Revises: 01f4f5567376
Create Date: 2026-06-22 21:35:55.933591

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "257485de2655"
down_revision: str | Sequence[str] | None = "01f4f5567376"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


# Typed, so the value binds as 1/0 on SQLite (as the literal did) and as a
# boolean on Postgres, which refuses "= 1" for a boolean column.
_app_config = sa.table("app_config", sa.column("enable_fingerprint_identification", sa.Boolean()))


def upgrade() -> None:
    op.execute(_app_config.update().values(enable_fingerprint_identification=True))


def downgrade() -> None:
    op.execute(_app_config.update().values(enable_fingerprint_identification=False))
