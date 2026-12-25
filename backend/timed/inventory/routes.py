from contextlib import contextmanager
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import AwareDatetime
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from timed.auth.routes import get_accounts, request_identity
from timed.inventory.commands import CommandFailure, ERROR_STATUS, execute_command, require_cabinet
from timed.inventory.models import (
    Batch, Cabinet, CommandResult, InvalidCommandRequest, InventoryCommand, InventoryError, Item, MovementPage,
    Page, Place, ScheduleCommand, Unit,
)
from timed.legacy_cutover import inventory_writer_allowed

router = APIRouter(prefix="/v1/households/{household_id}", tags=["inventory"])
PageSize = Annotated[int, Query(ge=1, le=100)]
_NO_STORE = {"Cache-Control": "no-store"}
SCHEDULE_REFUSALS = {"off": "schedule_unavailable", "read_only": "schedule_read_only"}
_CABINET = "/cabinets/{cabinet_id}"
_BATCH = _CABINET + "/batches/{batch_id}"
_ALLOWED = text("SELECT app.allowed(:household, :writing)")
_BATCH_COLUMNS = """
    b.id, b.item_id, b.place_id, b.package_id, b.display_name, b.unit, b.balance,
    b.version, b.local_barcode, b.lot, b.acquired_on, b.expires_on, b.expiry_precision, b.expiry_origin
"""


def _not_found() -> HTTPException:
    return HTTPException(404, "Inventory resource not found", headers=_NO_STORE)


@contextmanager
def _transaction(request: Request, household_id: UUID, *, writing: bool = False):
    accounts = get_accounts(request)
    try:
        identity = request_identity(request, accounts, writing=writing)
        with accounts.transaction(identity) as session:
            params = {"household": household_id}
            if not session.scalar(_ALLOWED, {**params, "writing": False}):
                raise _not_found()
            if writing:
                if not session.scalar(_ALLOWED, {**params, "writing": True}):
                    raise HTTPException(403, "Inventory write access required", headers=_NO_STORE)
                if not request.app.state.schema_contract.holds(session):
                    # Nothing is recorded, so the client keeps its command and may repeat it later.
                    raise HTTPException(503, "schema_incompatible", headers=_NO_STORE)
                try:
                    session.execute(text("SELECT app.lock_group(:household)"), params)
                except DBAPIError as error:
                    if getattr(error.orig, "sqlstate", None) == "42501":
                        raise _not_found() from None
                    raise
                # Use a fresh READ COMMITTED statement after any wait on the ACL lock.
                accounts.require_active(session, identity, lock=True)
                if not session.scalar(_ALLOWED, {**params, "writing": True}):
                    raise _not_found()
            yield session
            if writing:
                accounts.require_active(session, identity)
    except CommandFailure:
        raise _not_found() from None
    except SQLAlchemyError:
        raise HTTPException(503, "Inventory temporarily unavailable", headers=_NO_STORE) from None


def _page(model, rows, limit: int):
    return Page[model](items=rows[:limit], next_after=rows[limit - 1]["id"] if len(rows) > limit else None)


def _batch(session, household_id: UUID, cabinet_id: UUID, batch_id: UUID):
    require_cabinet(session, household_id, cabinet_id)
    row = session.execute(text(f"""
        SELECT {_BATCH_COLUMNS} FROM app.batches b
        WHERE b.household_id = :household AND b.cabinet_id = :cabinet AND b.id = :batch
          AND b.deleted_at IS NULL
    """), {"household": household_id, "cabinet": cabinet_id, "batch": batch_id}).mappings().one_or_none()
    if row is None:
        raise _not_found()
    return row


@router.get("/inventory-units")
def inventory_units(request: Request, response: Response, household_id: UUID) -> list[Unit]:
    with _transaction(request, household_id) as session:
        rows = session.execute(text("""
            SELECT code, dimension, display_name FROM catalog.units ORDER BY code
        """)).mappings().all()
    response.headers.update(_NO_STORE)
    return [Unit.model_validate(row) for row in rows]


@router.get("/cabinets")
def cabinets(request: Request, response: Response, household_id: UUID,
             limit: PageSize = 50, after: UUID | None = None) -> Page[Cabinet]:
    with _transaction(request, household_id) as session:
        rows = session.execute(text("""
            SELECT id, name FROM app.cabinets
            WHERE household_id = :household AND deleted_at IS NULL
              AND (CAST(:after AS uuid) IS NULL OR id > :after)
            ORDER BY id LIMIT :cap
        """), {"household": household_id, "after": after, "cap": limit + 1}).mappings().all()
    response.headers.update(_NO_STORE)
    return _page(Cabinet, rows, limit)


@router.get(_CABINET + "/places")
def places(request: Request, response: Response, household_id: UUID, cabinet_id: UUID,
           limit: PageSize = 50, after: UUID | None = None) -> Page[Place]:
    with _transaction(request, household_id) as session:
        require_cabinet(session, household_id, cabinet_id)
        rows = session.execute(text("""
            SELECT id, name, version FROM app.places
            WHERE household_id = :household AND cabinet_id = :cabinet AND deleted_at IS NULL
              AND (CAST(:after AS uuid) IS NULL OR id > :after)
            ORDER BY id LIMIT :cap
        """), {"household": household_id, "cabinet": cabinet_id, "after": after,
               "cap": limit + 1}).mappings().all()
    response.headers.update(_NO_STORE)
    return _page(Place, rows, limit)


@router.get(_CABINET + "/items")
def items(request: Request, response: Response, household_id: UUID, cabinet_id: UUID,
          limit: PageSize = 50, after: UUID | None = None) -> Page[Item]:
    with _transaction(request, household_id) as session:
        require_cabinet(session, household_id, cabinet_id)
        rows = session.execute(text("""
            SELECT i.id, i.display_name, i.unit, sum(b.balance) AS balance
            FROM app.batches b JOIN app.items i ON i.household_id = b.household_id AND i.id = b.item_id
            WHERE b.household_id = :household AND b.cabinet_id = :cabinet
              AND b.deleted_at IS NULL AND i.deleted_at IS NULL
              AND (CAST(:after AS uuid) IS NULL OR i.id > :after)
            GROUP BY i.id ORDER BY i.id LIMIT :cap
        """), {"household": household_id, "cabinet": cabinet_id, "after": after,
               "cap": limit + 1}).mappings().all()
    response.headers.update(_NO_STORE)
    return _page(Item, rows, limit)


@router.get(_CABINET + "/batches")
def batches(request: Request, response: Response, household_id: UUID, cabinet_id: UUID,
            item_id: UUID | None = None, limit: PageSize = 50, after: UUID | None = None) -> Page[Batch]:
    with _transaction(request, household_id) as session:
        require_cabinet(session, household_id, cabinet_id)
        rows = session.execute(text(f"""
            SELECT {_BATCH_COLUMNS} FROM app.batches b
            WHERE b.household_id = :household AND b.cabinet_id = :cabinet AND b.deleted_at IS NULL
              AND (CAST(:item AS uuid) IS NULL OR b.item_id = :item)
              AND (CAST(:after AS uuid) IS NULL OR b.id > :after)
            ORDER BY b.id LIMIT :cap
        """), {"household": household_id, "cabinet": cabinet_id, "item": item_id,
               "after": after, "cap": limit + 1}).mappings().all()
    response.headers.update(_NO_STORE)
    return _page(Batch, rows, limit)


@router.get(_BATCH)
def batch(request: Request, response: Response, household_id: UUID, cabinet_id: UUID, batch_id: UUID) -> Batch:
    with _transaction(request, household_id) as session:
        row = _batch(session, household_id, cabinet_id, batch_id)
    response.headers.update(_NO_STORE)
    return Batch.model_validate(row)


@router.get(_BATCH + "/movements")
def movements(request: Request, response: Response, household_id: UUID, cabinet_id: UUID, batch_id: UUID,
              limit: PageSize = 50, before_at: AwareDatetime | None = None,
              before_id: UUID | None = None) -> MovementPage:
    if (before_at is None) != (before_id is None):
        raise HTTPException(422, "Provide both movement cursor fields", headers=_NO_STORE)
    with _transaction(request, household_id) as session:
        _batch(session, household_id, cabinet_id, batch_id)
        rows = session.execute(text("""
            SELECT id, kind, delta, occurred_at FROM app.movements
            WHERE household_id = :household AND batch_id = :batch
              AND (CAST(:before_at AS timestamptz) IS NULL OR
                   (occurred_at, id) < (CAST(:before_at AS timestamptz), CAST(:before_id AS uuid)))
            ORDER BY occurred_at DESC, id DESC LIMIT :cap
        """), {"household": household_id, "batch": batch_id, "before_at": before_at,
               "before_id": before_id, "cap": limit + 1}).mappings().all()
    response.headers.update(_NO_STORE)
    last = rows[limit - 1] if len(rows) > limit else None
    return MovementPage(items=rows[:limit], next_before_at=last["occurred_at"] if last else None,
                        next_before_id=last["id"] if last else None)


@router.post("/commands", responses={
    401: {"model": InventoryError},
    403: {"model": InventoryError},
    404: {"model": InventoryError | CommandResult},
    409: {"model": CommandResult},
    422: {"model": InvalidCommandRequest | CommandResult},
    503: {"model": InventoryError},
})
def command(request: Request, response: Response, household_id: UUID, body: InventoryCommand,
            resolve_only: bool = False) -> CommandResult:
    with _transaction(request, household_id, writing=True) as session:
        if resolve_only:
            require_cabinet(session, household_id, body.cabinet_id)
            result = execute_command(session, household_id, body, resolve_only=True)
        elif isinstance(body, ScheduleCommand) and request.app.state.schedule_mode != "on":
            # Not recorded: a command sent earlier keeps its outcome, available through resolve_only.
            result = CommandResult(command_id=body.command_id, entity_id=body.entity_id, status="conflict",
                                   reason=SCHEDULE_REFUSALS[request.app.state.schedule_mode])
        elif inventory_writer_allowed(request, session, household_id, body.cabinet_id):
            result = execute_command(session, household_id, body)
        else:
            result = CommandResult(command_id=body.command_id, entity_id=body.entity_id, status="conflict",
                                   reason="legacy_cutover_required")
    response.headers.update(_NO_STORE)
    if result.reason is not None:
        response.status_code = ERROR_STATUS.get(result.reason, 409)
    return result
