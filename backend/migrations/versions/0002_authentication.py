"""Provision accounts atomically and store server-side authentication state."""

from alembic import op

revision = "0002_authentication"
down_revision = "0001_postgresql_v1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    connection = op.get_bind()
    if not connection.exec_driver_sql("""
        SELECT NOT (r.rolsuper OR r.rolbypassrls) AND n.nspowner = r.oid
        FROM pg_roles r CROSS JOIN pg_namespace n
        WHERE r.rolname = current_user AND n.nspname = 'app'
    """).scalar_one_or_none():
        raise RuntimeError("Migrate as the existing app schema owner without SUPERUSER or BYPASSRLS")

    connection.exec_driver_sql("""
        CREATE SCHEMA auth;
        REVOKE ALL ON SCHEMA auth FROM PUBLIC;

        CREATE TABLE auth.web_flows (
            state_hash bytea PRIMARY KEY,
            code_verifier text NOT NULL,
            nonce text NOT NULL,
            expires_at timestamptz NOT NULL
        );
        CREATE INDEX web_flows_expiry ON auth.web_flows(expires_at);

        CREATE TABLE auth.web_sessions (
            handle_hash bytea PRIMARY KEY,
            access_token bytea NOT NULL,
            issuer text NOT NULL,
            session_hash bytea NOT NULL,
            expires_at timestamptz NOT NULL
        );
        CREATE INDEX web_sessions_expiry ON auth.web_sessions(expires_at);

        CREATE TABLE auth.revoked_sessions (
            issuer text NOT NULL,
            session_hash bytea NOT NULL,
            revoked_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (issuer, session_hash)
        );

        CREATE FUNCTION auth.resolve_account(oidc_issuer text, oidc_subject text)
        RETURNS uuid LANGUAGE sql STABLE
        SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            SELECT id FROM app.accounts
            WHERE issuer = oidc_issuer AND subject = oidc_subject AND disabled_at IS NULL
        $$;

        CREATE FUNCTION auth.provision_account(oidc_issuer text, oidc_subject text, label text)
        RETURNS uuid LANGUAGE plpgsql
        SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        DECLARE
            account uuid;
            personal uuid;
        BEGIN
            INSERT INTO app.accounts(issuer, subject)
            VALUES (oidc_issuer, oidc_subject)
            ON CONFLICT (issuer, subject) DO NOTHING
            RETURNING id INTO account;

            IF account IS NULL THEN
                RETURN auth.resolve_account(oidc_issuer, oidc_subject);
            END IF;

            INSERT INTO app.profiles(account_id, display_name) VALUES (account, label);
            INSERT INTO app.households(name, personal_owner)
            VALUES ('Personal workspace', account) RETURNING id INTO personal;
            INSERT INTO app.members(household_id, account_id, role)
            VALUES (personal, account, 'owner');
            INSERT INTO app.cabinets(household_id, name) VALUES (personal, 'Personal cabinet');
            RETURN account;
        END $$;

        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA auth FROM PUBLIC;
        GRANT USAGE ON SCHEMA auth TO timed_runtime;
        GRANT EXECUTE ON FUNCTION auth.resolve_account(text, text),
            auth.provision_account(text, text, text) TO timed_runtime;
        GRANT SELECT, INSERT, DELETE ON auth.web_flows, auth.web_sessions TO timed_runtime;
        GRANT SELECT, INSERT ON auth.revoked_sessions TO timed_runtime;
    """, execution_options={"no_parameters": True})


def downgrade() -> None:
    op.execute("DROP FUNCTION auth.provision_account(text, text, text)")
    op.execute("DROP FUNCTION auth.resolve_account(text, text)")
    op.execute("DROP TABLE auth.revoked_sessions, auth.web_sessions, auth.web_flows")
    op.execute("DROP SCHEMA auth")
