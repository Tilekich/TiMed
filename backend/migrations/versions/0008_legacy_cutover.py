"""Remember an explicit cutover without touching imported stock."""

from alembic import op

revision = "0008_legacy_cutover"
down_revision = "0007_legacy_import"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE app.legacy_cutovers (
            import_id uuid PRIMARY KEY,
            owner_id uuid NOT NULL,
            household_id uuid NOT NULL,
            browser_id uuid NOT NULL,
            FOREIGN KEY (import_id,owner_id,household_id)
                REFERENCES app.legacy_imports(id,owner_id,household_id) ON DELETE CASCADE
        )
    """)
    op.execute("ALTER TABLE app.legacy_cutovers ENABLE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY own_cutover ON app.legacy_cutovers
            USING (owner_id=app.actor() AND app.allowed(household_id,false))
            WITH CHECK (owner_id=app.actor() AND app.allowed(household_id,true))
    """)
    op.execute("GRANT SELECT, INSERT ON app.legacy_cutovers TO timed_runtime")


def downgrade() -> None:
    connection = op.get_bind()
    connection.exec_driver_sql("LOCK TABLE app.legacy_cutovers IN ACCESS EXCLUSIVE MODE")
    if connection.exec_driver_sql("SELECT EXISTS (SELECT FROM app.legacy_cutovers)").scalar_one():
        raise RuntimeError("Cannot downgrade activated cutovers")
    op.execute("DROP TABLE app.legacy_cutovers")
