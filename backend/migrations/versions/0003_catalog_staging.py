"""Allow the closed importer to record its staging checkpoint."""

from alembic import op

revision = "0003_catalog_staging"
down_revision = "0002_authentication"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("GRANT UPDATE(counts) ON ingest.imports TO timed_import")


def downgrade() -> None:
    op.execute("REVOKE UPDATE(counts) ON ingest.imports FROM timed_import")
