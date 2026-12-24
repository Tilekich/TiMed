import json
from decimal import Decimal
from hashlib import sha256
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from timed.inventory.models import (
    AddBatch, BatchInput, ChangeStock, CommandResult, CreateItem, CreatePlace, DeletePlace,
    Expiry, InventoryCommand, RenamePlace, UpdateBatch,
)


class CommandFailure(Exception):
    def __init__(self, reason: str, server_version: int = 0):
        self.reason = reason
        self.server_version = server_version


ERROR_STATUS = {
    "not_found": 404,
    "unknown_unit": 422,
    "catalog_not_available": 422,
    "entity_conflict": 409,
    "place_in_use": 409,
    "stale_version": 409,
    "insufficient_stock": 409,
    "stock_limit": 409,
    "command_not_applied": 409,
}


def require_cabinet(session: Session, household_id: UUID, cabinet_id: UUID) -> None:
    exists = session.scalar(text("""
        SELECT id FROM app.cabinets
        WHERE household_id = :household AND id = :cabinet AND deleted_at IS NULL
    """), {"household": household_id, "cabinet": cabinet_id})
    if exists is None:
        raise CommandFailure("not_found")


def _set_expected(session: Session, entity_id: UUID, version: int) -> None:
    session.execute(text("SELECT sync.expect_version(:id, :version)"), {"id": entity_id, "version": version})


def _expect(session: Session, entity_id: UUID, version: int, current: int) -> None:
    if version != current:
        raise CommandFailure("stale_version", current)
    _set_expected(session, entity_id, version)


def _place_version(session: Session, scope: dict, place_id: UUID) -> int:
    version = session.scalar(text("""
        SELECT version FROM app.places
        WHERE household_id = :household AND cabinet_id = :cabinet
          AND id = :place AND deleted_at IS NULL
    """), {**scope, "place": place_id})
    if version is None:
        raise CommandFailure("not_found")
    return version


def _expiry(expiry: Expiry | None, origin: str = "manual") -> dict:
    return {
        "expires_on": expiry.as_date() if expiry else None,
        "precision": expiry.precision if expiry else None,
        "origin": origin if expiry else None,
    }


def _movement(session: Session, scope: dict, batch_id: UUID, kind: str, delta: Decimal) -> None:
    session.execute(text("""
        INSERT INTO app.movements (household_id, batch_id, command_id, line_no, kind, delta, occurred_at)
        VALUES (:household, :batch, :command, 1, :kind, :delta, statement_timestamp())
    """), {**scope, "batch": batch_id, "kind": kind, "delta": delta})


def _add_batch(session: Session, scope: dict, batch: BatchInput, batch_id: UUID, item_id: UUID) -> None:
    _place_version(session, scope, batch.place_id)
    # Check public admission at the statement that creates the association.
    version = session.scalar(text("""
        INSERT INTO app.batches (
            id, household_id, cabinet_id, place_id, item_id, package_id, display_name, unit,
            local_barcode, lot, acquired_on, expires_on, expiry_precision, expiry_origin,
            expiry_confirmed_by, expiry_confirmed_at
        )
        SELECT :batch, :household, :cabinet, :place, i.id, :package, i.display_name, i.unit,
               :barcode, :lot, :acquired, :expires_on, :precision, :origin,
               CASE WHEN CAST(:expires_on AS date) IS NOT NULL THEN app.actor() END,
               CASE WHEN CAST(:expires_on AS date) IS NOT NULL THEN statement_timestamp() END
        FROM app.items i
        WHERE i.household_id = :household AND i.id = :item AND i.deleted_at IS NULL
          AND (CAST(:package AS uuid) IS NULL OR app.inventory_package_allowed(:market, :package))
        RETURNING version
    """), {
        **scope, **_expiry(batch.expiry, scope["expiry_origin"]), "batch": batch_id, "item": item_id, "place": batch.place_id,
        "package": batch.catalog.package_id if batch.catalog else None,
        "market": batch.catalog.market if batch.catalog else None,
        "barcode": batch.local_barcode, "lot": batch.lot, "acquired": batch.acquired_on,
    })
    if version is None:
        if not session.scalar(text("""
            SELECT EXISTS (SELECT FROM app.items
                WHERE household_id = :household AND id = :item AND deleted_at IS NULL)
        """), {**scope, "item": item_id}):
            raise CommandFailure("not_found")
        raise CommandFailure("catalog_not_available")
    quantity = Decimal(batch.opening_quantity)
    if quantity:
        _set_expected(session, batch_id, version)
        _movement(session, scope, batch_id, "opening", quantity)


def _change_place(session: Session, scope: dict, command: RenamePlace | DeletePlace) -> None:
    version = _place_version(session, scope, command.entity_id)
    _expect(session, command.entity_id, command.base_version, version)
    if isinstance(command, RenamePlace):
        session.execute(text("""
            UPDATE app.places SET name = :name WHERE household_id = :household AND id = :entity
        """), {**scope, "name": command.name})
        return
    if session.scalar(text("""
        SELECT EXISTS (SELECT FROM app.batches WHERE household_id = :household
          AND cabinet_id = :cabinet AND place_id = :entity AND deleted_at IS NULL)
    """), scope):
        raise CommandFailure("place_in_use", version)
    session.execute(text("""
        UPDATE app.places SET deleted_at = statement_timestamp() WHERE household_id = :household AND id = :entity
    """), scope)


def _change_batch(session: Session, scope: dict, command: UpdateBatch | ChangeStock) -> None:
    row = session.execute(text("""
        SELECT balance, version FROM app.batches
        WHERE household_id = :household AND cabinet_id = :cabinet AND id = :entity
          AND deleted_at IS NULL
        FOR UPDATE
    """), scope).one_or_none()
    if row is None:
        raise CommandFailure("not_found")
    _expect(session, command.entity_id, command.base_version, row.version)
    if isinstance(command, UpdateBatch):
        if command.place_id is not None:
            _place_version(session, scope, command.place_id)
        session.execute(text("""
            UPDATE app.batches SET place_id = COALESCE(:place, place_id),
                expires_on = CASE WHEN :change_expiry THEN :expires_on ELSE expires_on END,
                expiry_precision = CASE WHEN :change_expiry THEN :precision ELSE expiry_precision END,
                expiry_origin = CASE WHEN :change_expiry THEN :origin ELSE expiry_origin END,
                expiry_confirmed_by = CASE WHEN NOT :change_expiry THEN expiry_confirmed_by
                    WHEN CAST(:expires_on AS date) IS NOT NULL THEN app.actor() END,
                expiry_confirmed_at = CASE WHEN NOT :change_expiry THEN expiry_confirmed_at
                    WHEN CAST(:expires_on AS date) IS NOT NULL THEN statement_timestamp() END
            WHERE household_id = :household AND id = :entity
        """), {**scope, **_expiry(command.expiry), "place": command.place_id,
               "change_expiry": "expiry" in command.model_fields_set})
        return
    credit = command.kind == "stock.credit"
    delta = Decimal(command.quantity) if credit else -Decimal(command.quantity)
    balance = row.balance + delta
    if balance < 0:
        raise CommandFailure("insufficient_stock", row.version)
    if balance >= 10**15:
        raise CommandFailure("stock_limit", row.version)
    _movement(session, scope, command.entity_id, "purchase" if credit else "adjust", delta)


def _apply(session: Session, scope: dict, command: InventoryCommand) -> None:
    require_cabinet(session, scope["household"], command.cabinet_id)
    match command:
        case CreatePlace():
            session.execute(text("""
                INSERT INTO app.places (id, household_id, cabinet_id, name)
                VALUES (:entity, :household, :cabinet, :name)
            """), {**scope, "name": command.name})
        case RenamePlace() | DeletePlace():
            _change_place(session, scope, command)
        case CreateItem():
            created = session.scalar(text("""
                INSERT INTO app.items (id, household_id, display_name, unit)
                SELECT :entity, :household, :name, code FROM catalog.units WHERE code = :unit
                RETURNING id
            """), {**scope, "name": command.display_name, "unit": command.unit})
            if created is None:
                raise CommandFailure("unknown_unit")
            _add_batch(session, scope, command.batch, command.batch_id, command.entity_id)
        case AddBatch():
            _add_batch(session, scope, command.batch, command.entity_id, command.item_id)
        case UpdateBatch() | ChangeStock():
            _change_batch(session, scope, command)


def execute_command(session: Session, household_id: UUID, command: InventoryCommand, *,
                    expiry_origin: str = "manual", resolve_only: bool = False) -> CommandResult:
    scope = {"household": household_id, "cabinet": command.cabinet_id,
             "entity": command.entity_id, "command": command.command_id, "expiry_origin": expiry_origin}
    excluded = {"command_id"}
    if isinstance(command, UpdateBatch) and "expiry" not in command.model_fields_set:
        excluded.add("expiry")
    payload = {"household_id": str(household_id), **command.model_dump(mode="json", exclude=excluded)}
    if expiry_origin != "manual":
        payload["expiry_origin"] = expiry_origin
    request_hash = sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    created = session.scalar(text("""
        INSERT INTO sync.commands (id, household_id, actor_id, request_hash, status)
        VALUES (:command, :household, app.actor(), :digest, 'pending')
        ON CONFLICT (id) DO NOTHING RETURNING id
    """), {**scope, "digest": request_hash})
    identity = {"command_id": command.command_id, "entity_id": command.entity_id}
    if created is None:
        previous = session.execute(text("""
            SELECT c.request_hash, c.status, f.reason, f.server_version
            FROM sync.commands c LEFT JOIN sync.conflicts f ON f.command_id = c.id
            WHERE c.id = :command AND c.household_id = :household AND c.actor_id = app.actor()
        """), scope).one_or_none()
        if previous is None or previous.request_hash != request_hash or previous.status == "pending":
            return CommandResult(**identity, status="conflict", reason="command_id_conflict")
        return CommandResult(**identity, status=previous.status, reason=previous.reason,
                             server_version=previous.server_version or None)

    # Retire an unrecorded ID while holding the same group lock as normal commands.
    # A delayed copy of that request must never apply after we report this outcome.
    failure = CommandFailure("command_not_applied") if resolve_only else None
    if not resolve_only:
        try:
            with session.begin_nested():
                _apply(session, scope, command)
        except CommandFailure as error:
            failure = error
        except IntegrityError as error:
            if getattr(error.orig, "sqlstate", None) != "23505":
                raise
            failure = CommandFailure("entity_conflict")

    status = "applied"
    if failure is not None:
        status = "conflict" if ERROR_STATUS[failure.reason] == 409 else "rejected"
        entity_type = {"place": "places", "item": "items"}.get(command.kind.split(".")[0], "batches")
        session.execute(text("""
            INSERT INTO sync.conflicts (command_id, entity, entity_id, base_version, server_version, reason)
            VALUES (:command, :entity_type, :entity, :base, :server, :reason)
        """), {
            **scope, "entity_type": entity_type, "base": getattr(command, "base_version", 0),
            "server": failure.server_version, "reason": failure.reason,
        })
    session.execute(text("""
        UPDATE sync.commands SET status = :status WHERE id = :command AND household_id = :household
    """), {**scope, "status": status})
    return CommandResult(**identity, status=status, reason=failure.reason if failure else None,
                         server_version=(failure.server_version or None) if failure else None)
