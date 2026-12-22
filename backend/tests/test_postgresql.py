import os
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlalchemy.pool import NullPool

from timed.config import LOOPBACK_IPS, Settings, database_url
from timed.db import Database
from timed.main import create_app

BACKEND = Path(__file__).resolve().parents[1]
SCHEMAS = "('app', 'sync', 'catalog', 'ingest')"


@pytest.fixture(scope="module")
def local_postgresql():
    migration = os.environ.get("TIMED_TEST_MIGRATION_DATABASE_URL")
    runtime = os.environ.get("TIMED_TEST_DATABASE_URL")
    if not migration and not runtime:
        pytest.skip("Set both TIMED_TEST_*_DATABASE_URL variables for PostgreSQL tests")
    if not migration or not runtime:
        pytest.fail("Both PostgreSQL test URLs are required")

    owner_url = database_url(SecretStr(migration))
    api_url = database_url(SecretStr(runtime))
    assert owner_url.database.startswith("timed_test_")
    assert owner_url.host in LOOPBACK_IPS
    assert (owner_url.host, owner_url.port, owner_url.database) == (
        api_url.host, api_url.port, api_url.database,
    )
    assert owner_url.port is not None and owner_url.username != api_url.username

    owner = create_engine(owner_url, poolclass=NullPool, hide_parameters=True)
    al = Config(str(BACKEND / "alembic.ini"))
    settings = Settings(database_url=runtime, pool_size=1, statement_timeout_ms=1000)
    with pytest.MonkeyPatch.context() as env:
        env.setenv("TIMED_MIGRATION_DATABASE_URL", migration)
        try:
            with owner.connect() as connection:
                assert not connection.scalar(text(f"""
                    SELECT EXISTS (SELECT FROM pg_namespace WHERE nspname IN {SCHEMAS})
                """)), "Integration tests require a disposable empty database"
                if connection.scalar(text("SELECT to_regclass('public.alembic_version')")):
                    assert not connection.scalar(text("SELECT version_num FROM public.alembic_version"))
            yield owner, al, settings
        finally:
            owner.dispose()


def test_migration_lifecycle(local_postgresql):
    owner, al, settings = local_postgresql
    # An intentional collision near the start checks atomic DDL on upgrade failure.
    with owner.begin() as connection:
        connection.execute(text("CREATE SCHEMA app"))
    try:
        with pytest.raises(DBAPIError) as error:
            command.upgrade(al, "head")
        assert error.value.orig.sqlstate == "42P06"
        with owner.connect() as connection:
            assert connection.scalar(text(f"""
                SELECT array_agg(nspname::text) FROM pg_namespace WHERE nspname IN {SCHEMAS}
            """)) == ["app"]
    finally:
        with owner.begin() as connection:
            connection.execute(text("DROP SCHEMA app"))

    with TestClient(create_app(settings)) as client:
        assert client.get("/v1/health/ready").status_code == 503
        command.upgrade(al, "head")
        try:
            command.upgrade(al, "head")  # No-op at head.
            with owner.connect() as connection:
                assert connection.scalar(text("SELECT version_num FROM public.alembic_version")) == (
                    "0001_postgresql_v1"
                )
                assert connection.execute(text(f"""
                    SELECT n.nspname, count(*) FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname IN {SCHEMAS} AND c.relkind = 'r'
                    GROUP BY n.nspname ORDER BY n.nspname
                """)).all() == [("app", 14), ("catalog", 16), ("ingest", 4), ("sync", 3)]
                assert connection.scalar(text("SELECT count(*) FROM catalog.reviewed_gtins")) == 0
            assert client.get("/v1/health/ready").json() == {"status": "ok"}
        finally:
            command.downgrade(al, "base")
        assert client.get("/v1/health/ready").status_code == 503
        with owner.connect() as connection:
            assert connection.scalar(text(f"""
                SELECT count(*) FROM pg_namespace WHERE nspname IN {SCHEMAS}
            """)) == 0
            assert connection.scalar(text("""
                SELECT count(*) FROM pg_roles WHERE rolname IN
                ('timed_runtime', 'timed_privacy', 'timed_import', 'timed_review', 'timed_publish')
            """)) == 5


@pytest.fixture
def migrated_postgresql(local_postgresql):
    owner, al, settings = local_postgresql
    command.upgrade(al, "head")
    try:
        with owner.begin() as connection:
            alice, bob, reader = connection.scalars(text("""
                INSERT INTO app.accounts(issuer, subject)
                VALUES ('synthetic', 'alice'), ('synthetic', 'bob'), ('synthetic', 'reader')
                RETURNING id
            """)).all()
            group_a, group_b = connection.scalars(text("""
                INSERT INTO app.households(name) VALUES ('synthetic A'), ('synthetic B')
                RETURNING id
            """)).all()
            connection.execute(text("""
                INSERT INTO app.members(household_id, account_id, role)
                VALUES (:a, :alice, 'owner'), (:b, :bob, 'owner'), (:a, :reader, 'reader')
            """), {"a": group_a, "b": group_b, "alice": alice, "bob": bob, "reader": reader})
            connection.execute(text("""
                INSERT INTO app.cabinets(household_id, name)
                VALUES (:a, 'synthetic A'), (:b, 'synthetic B')
            """), {"a": group_a, "b": group_b})
        yield owner, settings, (alice, bob, reader), (group_a, group_b)
    finally:
        command.downgrade(al, "base")


def test_same_physical_connection_isolates_actors(migrated_postgresql):
    owner, settings, (alice, bob, reader), (group_a, group_b) = migrated_postgresql
    with TestClient(create_app(settings)) as client:
        database = client.app.state.database
        with database.transaction(actor_id=alice) as session:
            pid = session.scalar(text("SELECT pg_backend_pid()"))
            assert session.scalar(text("SELECT app.actor()")) == alice
            assert session.scalar(text("SHOW transaction_isolation")) == "read committed"
            assert session.scalars(text("SELECT id FROM app.accounts")).all() == [alice]
            assert session.scalars(text("SELECT household_id FROM app.cabinets")).all() == [group_a]
            assert session.scalars(text("SELECT household_id FROM sync.changes")).all() == [group_a]
            session.execute(text("SELECT app.lock_group(:id)"), {"id": group_a})
            session.execute(text("""
                INSERT INTO app.cabinets(household_id, name) VALUES (:id, 'committed')
            """), {"id": group_a})

        assert client.get("/v1/health/ready").status_code == 200
        with database.transaction() as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert session.scalar(text("SELECT app.actor()")) is None
            assert not session.scalars(text("SELECT id FROM app.cabinets")).all()

        with database.transaction(actor_id=bob) as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert session.scalar(text("SELECT app.actor()")) == bob
            assert session.scalars(text("SELECT household_id FROM app.cabinets")).all() == [group_b]
            assert session.scalars(text("SELECT household_id FROM sync.changes")).all() == [group_b]

        with database.transaction(actor_id=reader) as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert session.scalars(text("SELECT name FROM app.cabinets ORDER BY name")).all() == [
                "committed", "synthetic A",
            ]
        with pytest.raises(DBAPIError) as denied:
            with database.transaction(actor_id=reader) as session:
                session.execute(text("""
                    INSERT INTO app.cabinets(household_id, name) VALUES (:id, 'denied by RLS')
                """), {"id": group_a})
        assert denied.value.orig.sqlstate == "42501"

        with owner.begin() as connection:
            connection.execute(text("""
                UPDATE app.members SET revoked_at = now()
                WHERE household_id = :group AND account_id = :reader
            """), {"group": group_a, "reader": reader})
        with database.transaction(actor_id=reader) as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert not session.scalars(text("SELECT id FROM app.cabinets")).all()
            assert not session.scalars(text("SELECT cursor FROM sync.changes")).all()


@pytest.mark.parametrize("failure", ["exception", "database_error", "cancelled_query"])
def test_pool_rolls_back_writes_and_actor_context(migrated_postgresql, failure):
    owner, settings, (alice, bob, _), (group_a, group_b) = migrated_postgresql
    database = Database(settings)
    try:
        expected_error = RuntimeError if failure == "exception" else DBAPIError
        with pytest.raises(expected_error) as error:
            with database.transaction(actor_id=alice) as session:
                pid = session.scalar(text("SELECT pg_backend_pid()"))
                session.execute(text("SELECT app.lock_group(:id)"), {"id": group_a})
                session.execute(text("""
                    INSERT INTO app.cabinets(household_id, name) VALUES (:id, 'rolled back')
                """), {"id": group_a})
                if failure == "cancelled_query":
                    session.execute(text("SELECT pg_sleep(10)"))
                elif failure == "database_error":
                    session.execute(text("SELECT app.bind_actor(:actor)"), {"actor": bob})
                else:
                    raise RuntimeError("synthetic fault")
        if failure != "exception":
            assert error.value.orig.sqlstate == (
                "57014" if failure == "cancelled_query" else "42501"
            )

        with database.transaction() as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert session.scalar(text("SELECT app.actor()")) is None
        with database.transaction(actor_id=bob) as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert session.scalars(text("SELECT household_id FROM app.cabinets")).all() == [group_b]
        with owner.connect() as connection:
            assert connection.scalar(text("SELECT count(*) FROM app.cabinets WHERE name='rolled back'")) == 0
    finally:
        database.close()


def test_pool_discards_role_and_session_settings(migrated_postgresql):
    _, settings, (alice, _, _), _ = migrated_postgresql
    database = Database(settings)
    try:
        with database.transaction(actor_id=alice) as session:
            pid = session.scalar(text("SELECT pg_backend_pid()"))
            # Deliberately leave session residue; application code uses only transaction-local settings.
            session.execute(text("SET ROLE timed_runtime"))
            session.execute(text("SELECT set_config('timed.actor', :actor, false)"), {"actor": str(alice)})
        with database.transaction() as session:
            assert session.scalar(text("SELECT pg_backend_pid()")) == pid
            assert session.scalar(text("SELECT current_user = session_user"))
            assert not session.scalar(text("SELECT current_setting('timed.actor', true)"))
    finally:
        database.close()


def test_two_simultaneous_pool_leases_keep_distinct_actors(migrated_postgresql):
    _, settings, (alice, bob, _), (group_a, group_b) = migrated_postgresql
    database = Database(settings.model_copy(update={"pool_size": 2}))
    try:
        with database.transaction(actor_id=alice) as first:
            with database.transaction(actor_id=bob) as second:
                assert first.scalar(text("SELECT pg_backend_pid()")) != second.scalar(
                    text("SELECT pg_backend_pid()")
                )
                assert first.scalars(text("SELECT household_id FROM app.cabinets")).all() == [group_a]
                assert second.scalars(text("SELECT household_id FROM app.cabinets")).all() == [group_b]
    finally:
        database.close()


def test_runtime_pool_rejects_migration_owner(migrated_postgresql):
    settings = Settings(database_url=os.environ["TIMED_TEST_MIGRATION_DATABASE_URL"])
    database = Database(settings)
    try:
        with pytest.raises(SQLAlchemyError, match="unprivileged timed_runtime login"):
            with database.transaction():
                pytest.fail("The database owner must not be accepted by the runtime pool")
    finally:
        database.close()
