from alembic import context
from sqlalchemy import create_engine, pool

from timed.config import MigrationSettings, database_url


def run_migrations() -> None:
    if context.is_offline_mode():
        raise RuntimeError("TiMed migrations require an online PostgreSQL connection")

    settings = MigrationSettings()
    engine = create_engine(
        database_url(settings.migration_database_url),
        poolclass=pool.NullPool,
        hide_parameters=True,
        connect_args={
            "connect_timeout": settings.connect_timeout_seconds,
            "prepare_threshold": None,
            "options": "-c search_path=pg_catalog,pg_temp",
        },
    )
    try:
        with engine.connect() as connection:
            context.configure(
                connection=connection, version_table_schema="public", transactional_ddl=True,
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


run_migrations()
