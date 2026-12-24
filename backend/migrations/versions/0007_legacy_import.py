"""Owner-only legacy import receipts and expiring history."""

from alembic import op

revision = "0007_legacy_import"
down_revision = "0006_inventory_api"
branch_labels = None
depends_on = None


def upgrade() -> None:
    connection = op.get_bind()
    if not connection.exec_driver_sql("""
        SELECT NOT (r.rolsuper OR r.rolbypassrls)
          AND (SELECT count(*) FROM pg_catalog.pg_namespace n
               WHERE n.nspname IN ('app', 'catalog') AND n.nspowner = r.oid) = 2
        FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
    """).scalar_one_or_none():
        raise RuntimeError("Migrate as the existing app and catalog schema owner without SUPERUSER or BYPASSRLS")
    connection.exec_driver_sql("""
        INSERT INTO catalog.units(code, dimension, display_name) VALUES
            ('legacy_tablet','count','таб.'), ('legacy_capsule','count','капс.'),
            ('legacy_ml','volume','мл'), ('legacy_g','mass','г'),
            ('legacy_item','count','шт.'), ('legacy_drop','count','капли'),
            ('legacy_sachet','count','саше') ON CONFLICT (code) DO NOTHING;

        CREATE TABLE app.legacy_imports (
            id uuid PRIMARY KEY,
            owner_id uuid NOT NULL UNIQUE REFERENCES app.accounts,
            household_id uuid NOT NULL,
            cabinet_id uuid NOT NULL,
            plan_hash ingest.digest NOT NULL,
            receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt)='object'),
            FOREIGN KEY (household_id,cabinet_id) REFERENCES app.cabinets(household_id,id),
            UNIQUE(id,owner_id,household_id)
        );
        CREATE TABLE app.legacy_history (
            import_id uuid PRIMARY KEY,
            owner_id uuid NOT NULL,
            household_id uuid NOT NULL,
            expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
            history jsonb NOT NULL CHECK (jsonb_typeof(history)='object'),
            FOREIGN KEY (import_id,owner_id,household_id)
                REFERENCES app.legacy_imports(id,owner_id,household_id)
        );
        CREATE INDEX legacy_history_expiry ON app.legacy_history(expires_at);

        ALTER TABLE app.legacy_imports ENABLE ROW LEVEL SECURITY;
        ALTER TABLE app.legacy_history ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_legacy_receipt ON app.legacy_imports
            USING (owner_id=app.actor() AND app.allowed(household_id,false))
            WITH CHECK (owner_id=app.actor() AND app.allowed(household_id,true)
                AND EXISTS (SELECT FROM app.households h
                    WHERE h.id=household_id AND h.personal_owner=app.actor()));
        CREATE POLICY read_legacy_history ON app.legacy_history FOR SELECT
            USING (owner_id=app.actor() AND app.allowed(household_id,false)
                AND expires_at > statement_timestamp());
        CREATE POLICY insert_legacy_history ON app.legacy_history FOR INSERT
            WITH CHECK (owner_id=app.actor() AND app.allowed(household_id,true)
                AND expires_at > statement_timestamp());
        GRANT SELECT, INSERT ON app.legacy_imports, app.legacy_history TO timed_runtime;

        CREATE FUNCTION app.delete_own_legacy_history(legacy_id uuid, target uuid) RETURNS void
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            DELETE FROM app.legacy_history WHERE import_id=legacy_id
                AND household_id=target AND owner_id=app.actor() AND app.allowed(target,true)
        $$;
        CREATE FUNCTION app.purge_expired_legacy_history() RETURNS bigint
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            WITH expired AS (
                DELETE FROM app.legacy_history WHERE expires_at <= statement_timestamp() RETURNING 1
            ) SELECT count(*) FROM expired
        $$;
        REVOKE ALL ON FUNCTION app.delete_own_legacy_history(uuid,uuid),
            app.purge_expired_legacy_history() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION app.delete_own_legacy_history(uuid,uuid) TO timed_runtime;
    """, execution_options={"no_parameters": True})


def downgrade() -> None:
    op.execute("DROP FUNCTION app.delete_own_legacy_history(uuid,uuid), app.purge_expired_legacy_history()")
    op.execute("DROP TABLE app.legacy_history, app.legacy_imports")
    # Inventory already imported may reference these units. Keep them across rollback.
