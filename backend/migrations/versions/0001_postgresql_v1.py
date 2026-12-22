"""Apply the accepted TiMed PostgreSQL v1.0 baseline."""

from hashlib import sha256
from pathlib import Path

from alembic import op

revision = "0001_postgresql_v1"
down_revision = None
branch_labels = None
depends_on = None

SCHEMA_PATH = Path(__file__).resolve().parents[3] / "database" / "schema.sql"
SCHEMA_SHA256 = "1692210b1b96088b85a21b5a25ad37b3573349918f9b1dae0c1ec96bdc69c724"


def upgrade() -> None:
    connection = op.get_bind()
    if connection.dialect.server_version_info < (17,):
        raise RuntimeError("TiMed requires PostgreSQL 17 or newer")
    if connection.exec_driver_sql(
        "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user"
    ).scalar_one():
        raise RuntimeError("Migrate as the database owner without SUPERUSER or BYPASSRLS")

    baseline = SCHEMA_PATH.read_text(encoding="utf-8")
    if sha256(baseline.encode("utf-8")).hexdigest() != SCHEMA_SHA256:
        raise RuntimeError("The PostgreSQL v1.0 baseline is immutable; add a new revision")

    # Cluster roles are provisioned separately. Alembic owns the SQL transaction.
    body = baseline[baseline.index("CREATE SCHEMA ingest;"):baseline.rindex("COMMIT;")]
    connection.exec_driver_sql(body, execution_options={"no_parameters": True})


def downgrade() -> None:
    # These four schemas belong to TiMed. Cluster roles are shared and left intact.
    op.execute("DROP SCHEMA app, sync, catalog, ingest CASCADE")
