import os
from pathlib import Path

import pytest
from alembic.config import Config
from pydantic import SecretStr
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

from timed.config import LOOPBACK_IPS, Settings, database_url

BACKEND = Path(__file__).resolve().parents[1]
SCHEMAS = "('app', 'sync', 'catalog', 'ingest', 'auth', 'catalog_api')"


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
    alembic = Config(str(BACKEND / "alembic.ini"))
    settings = Settings(
        database_url=runtime, pool_size=1, statement_timeout_ms=1000, auth_enabled=False,
        catalog_database_url=None,
    )
    with pytest.MonkeyPatch.context() as env:
        env.setenv("TIMED_MIGRATION_DATABASE_URL", migration)
        try:
            with owner.connect() as connection:
                assert not connection.scalar(text(f"""
                    SELECT EXISTS (SELECT FROM pg_namespace WHERE nspname IN {SCHEMAS})
                """)), "Integration tests require a disposable empty database"
                if connection.scalar(text("SELECT to_regclass('public.alembic_version')")):
                    assert not connection.scalar(text("SELECT version_num FROM public.alembic_version"))
            yield owner, alembic, settings
        finally:
            owner.dispose()
