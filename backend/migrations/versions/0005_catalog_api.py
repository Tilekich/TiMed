"""Expose only released and verified catalog projections to a dedicated reader."""

from pathlib import Path

from alembic import op

revision = "0005_catalog_api"
down_revision = "0004_catalog_normalization"
branch_labels = None
depends_on = None


def upgrade() -> None:
    connection = op.get_bind()
    if not connection.exec_driver_sql("""
        SELECT NOT (r.rolsuper OR r.rolbypassrls) AND n.nspowner = r.oid
        FROM pg_roles r CROSS JOIN pg_namespace n
        WHERE r.rolname = current_user AND n.nspname = 'catalog'
    """).scalar_one_or_none():
        raise RuntimeError("Migrate as the existing catalog schema owner without SUPERUSER or BYPASSRLS")
    if not connection.exec_driver_sql("SELECT to_regrole('timed_catalog_read') IS NOT NULL").scalar_one():
        raise RuntimeError("Provision the catalog reader group with database/catalog_role.sql before upgrading")
    ddl = Path(__file__).with_suffix(".sql").read_text(encoding="utf-8")
    connection.exec_driver_sql(ddl, execution_options={"no_parameters": True})


def downgrade() -> None:
    op.execute("DROP TRIGGER staging_trade_name ON catalog.trade_names")
    op.execute("DROP TRIGGER staging_composition ON catalog.composition")
    op.execute("DROP TRIGGER staging_package_maker ON catalog.package_makers")
    op.execute("DROP INDEX catalog.catalog_api_name_prefix, catalog.catalog_api_substance_prefix")
    op.execute("DROP INDEX catalog.catalog_api_name_product, catalog.catalog_api_composition_substance")
    op.execute("DROP INDEX catalog.catalog_api_claim_package_market")
    op.execute("DROP SCHEMA catalog_api CASCADE")
    op.execute("GRANT SELECT ON catalog.reviewed_gtins TO timed_runtime")
