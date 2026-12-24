"""Grant the inventory API only the additional operations it needs."""

from alembic import op

revision = "0006_inventory_api"
down_revision = "0005_catalog_api"
branch_labels = None
depends_on = None


def upgrade() -> None:
    connection = op.get_bind()
    if not connection.exec_driver_sql("""
        SELECT NOT (r.rolsuper OR r.rolbypassrls)
          AND (SELECT count(*) FROM pg_catalog.pg_namespace n
               WHERE n.nspname IN ('app', 'catalog_api') AND n.nspowner = r.oid) = 2
        FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
    """).scalar_one_or_none():
        raise RuntimeError("Migrate as the existing app and catalog_api schema owner without SUPERUSER or BYPASSRLS")
    op.execute("GRANT UPDATE(name, deleted_at) ON app.places TO timed_runtime")
    op.execute("""
        CREATE FUNCTION app.inventory_package_allowed(region text, package uuid) RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            SELECT EXISTS (
                SELECT FROM catalog_api.approved_packages
                WHERE market = region AND package_id = package
            )
        $$
    """)
    op.execute("REVOKE ALL ON FUNCTION app.inventory_package_allowed(text,uuid) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION app.inventory_package_allowed(text,uuid) TO timed_runtime")
    op.execute("""
        INSERT INTO catalog.units(code, dimension, display_name)
        VALUES ('pack', 'count', 'Pack') ON CONFLICT (code) DO NOTHING
    """)


def downgrade() -> None:
    op.execute("DROP FUNCTION app.inventory_package_allowed(text,uuid)")
    op.execute("REVOKE UPDATE(name, deleted_at) ON app.places FROM timed_runtime")
    # Keep the reference unit: existing inventory or catalog records may use it.
