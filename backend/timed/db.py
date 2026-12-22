from collections.abc import Iterator
from contextlib import contextmanager
from uuid import UUID

from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from timed.config import Settings, database_url

_RUNTIME_ROLE_CHECK = """
    SELECT current_user = session_user
       AND r.rolname <> 'timed_runtime'
       AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb
                OR r.rolreplication)
       AND pg_has_role(r.oid, 'timed_runtime', 'USAGE')
       AND NOT EXISTS (
           SELECT FROM pg_roles other_role
           WHERE other_role.oid <> r.oid AND other_role.rolname <> 'timed_runtime'
             AND pg_has_role(r.oid, other_role.oid, 'MEMBER')
       )
       AND NOT EXISTS (
           SELECT FROM pg_auth_members m
           WHERE m.member = r.oid AND m.admin_option
       )
       AND NOT EXISTS (
           SELECT FROM pg_database WHERE datname = current_database() AND datdba = r.oid
       )
       AND NOT EXISTS (
           SELECT FROM pg_namespace
           WHERE nspname IN ('app', 'sync', 'catalog', 'ingest', 'auth') AND nspowner = r.oid
       )
    FROM pg_roles r WHERE r.rolname = session_user
"""


class Database:
    def __init__(self, settings: Settings):
        self.statement_timeout_ms = settings.statement_timeout_ms
        self.engine = create_engine(
            database_url(settings.database_url),
            connect_args={
                "connect_timeout": settings.connect_timeout_seconds,
                "prepare_threshold": None,
                "options": "-c search_path=pg_catalog,pg_temp",
            },
            isolation_level="READ COMMITTED",
            hide_parameters=True,
            pool_size=settings.pool_size,
            max_overflow=0,
            pool_timeout=settings.pool_timeout_seconds,
            pool_pre_ping=True,
            pool_reset_on_return=None,
        )
        event.listen(self.engine, "connect", self._check_runtime_role)
        event.listen(self.engine, "reset", self._reset_connection)

    @staticmethod
    def _check_runtime_role(connection, _record):
        if connection.info.server_version < 170000:
            raise SQLAlchemyError("TiMed requires PostgreSQL 17 or newer")
        with connection.transaction():
            allowed = connection.execute(_RUNTIME_ROLE_CHECK).fetchone()
            if not allowed or not allowed[0]:
                raise SQLAlchemyError("Expected a dedicated, unprivileged timed_runtime login")

    @staticmethod
    def _reset_connection(connection, _record, reset_state):
        if reset_state.terminate_only:
            return
        connection.rollback()
        # DISCARD ALL is only legal outside a transaction.
        connection.autocommit = True
        try:
            connection.execute("DISCARD ALL")
        finally:
            connection.autocommit = False
        # If reset raises, SQLAlchemy invalidates this physical connection.

    @contextmanager
    def transaction(self, *, actor_id: UUID | None = None) -> Iterator[Session]:
        """Own commit/rollback. Actor IDs must come from trusted server identity."""
        with Session(self.engine) as session, session.begin():
            session.execute(
                text("SELECT set_config('statement_timeout', :timeout, true)"),
                {"timeout": str(self.statement_timeout_ms)},
            )
            if actor_id is not None:
                self.bind_actor(session, actor_id)
            yield session

    @staticmethod
    def bind_actor(session: Session, actor_id: UUID) -> None:
        session.execute(
            text("SELECT app.bind_actor(CAST(:actor_id AS uuid))"),
            {"actor_id": actor_id},
        )

    def close(self) -> None:
        self.engine.dispose()
