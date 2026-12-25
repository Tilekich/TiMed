"""Version checks and ledger entries shared by inventory and schedule commands."""

from decimal import Decimal
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.orm import Session


class CommandFailure(Exception):
    def __init__(self, reason: str, server_version: int = 0):
        self.reason = reason
        self.server_version = server_version


def set_expected(session: Session, entity_id: UUID, version: int) -> None:
    session.execute(text("SELECT sync.expect_version(:id, :version)"), {"id": entity_id, "version": version})


def expect(session: Session, entity_id: UUID, version: int, current: int) -> None:
    if version != current:
        raise CommandFailure("stale_version", current)
    set_expected(session, entity_id, version)


def add_movement(session: Session, scope: dict, batch_id: UUID, kind: str, delta: Decimal, *,
                 occurrence_id: UUID | None = None, reverses: UUID | None = None, line: int = 1) -> None:
    session.execute(text("""
        INSERT INTO app.movements (household_id, batch_id, command_id, line_no, kind, delta, occurred_at,
                                   occurrence_id, reverses)
        VALUES (:household, :batch, :command, :line, :kind, :delta, statement_timestamp(), :occurrence, :reverses)
    """), {**scope, "batch": batch_id, "kind": kind, "delta": delta,
           "occurrence": occurrence_id, "reverses": reverses, "line": line})
