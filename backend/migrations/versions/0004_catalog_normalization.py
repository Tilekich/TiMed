"""Grant only the additional writes needed by the closed normalizer."""

from alembic import op

revision = "0004_catalog_normalization"
down_revision = "0003_catalog_staging"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("GRANT UPDATE(parsed, issues, state) ON ingest.staging TO timed_import")
    op.execute("GRANT INSERT ON catalog.forms, catalog.manufacturers TO timed_import")


def downgrade() -> None:
    op.execute("REVOKE INSERT ON catalog.forms, catalog.manufacturers FROM timed_import")
    op.execute("REVOKE UPDATE(parsed, issues, state) ON ingest.staging FROM timed_import")
