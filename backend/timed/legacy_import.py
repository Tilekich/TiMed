"""Bounded, explicitly confirmed import into an empty personal cabinet."""

import json
import re
import time
from asyncio import timeout
from contextlib import contextmanager
from datetime import UTC, date
from decimal import Decimal
from hashlib import sha256
from typing import Annotated, Literal
from uuid import UUID, uuid4, uuid5

from anyio import WouldBlock
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import AfterValidator, AwareDatetime, BeforeValidator, Field, StringConstraints, model_validator
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from timed.auth.routes import get_accounts, request_identity
from timed.inventory.commands import execute_command
from timed.inventory.models import (
    BatchInput, CreateItem, CreatePlace, Expiry, Input, Quantity, iso_date, positive, printable,
)

router = APIRouter(prefix="/v1/households/{household_id}/cabinets/{cabinet_id}/legacy-import", tags=["legacy import"])
NO_STORE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
MAX_BYTES = 512 * 1024
MAX_PARALLEL_SUBMISSIONS = 4
BODY_TIMEOUT_SECONDS = 5
CONFIRMATION_SECONDS = 600
UNIT_CODES = {
    "таб.": "legacy_tablet", "капс.": "legacy_capsule", "мл": "legacy_ml", "г": "legacy_g",
    "шт.": "legacy_item", "капли": "legacy_drop", "саше": "legacy_sachet",
}
LegacyUnit = Literal["таб.", "капс.", "мл", "г", "шт.", "капли", "саше"]


def exact_text(value: str) -> str:
    if value.strip() != value:
        raise ValueError("Unexpected whitespace")
    return printable(value)


def timestamp_text(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})", value
    ):
        raise ValueError("Expected an ISO timestamp")
    return value


def archive_timestamp(value):
    try:
        return value.astimezone(UTC)
    except OverflowError:
        raise ValueError("Timestamp outside the UTC calendar") from None


LegacyID = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=128), AfterValidator(exact_text)]
Label = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=200), AfterValidator(exact_text)]
Digest = Annotated[str, StringConstraints(strict=True, pattern=r"^[0-9a-f]{64}$")]
CalendarDate = Annotated[date, BeforeValidator(iso_date)]
ArchiveInstant = Annotated[AwareDatetime, BeforeValidator(timestamp_text), AfterValidator(archive_timestamp)]
ClockTime = Annotated[str, StringConstraints(strict=True, pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]


class Place(Input):
    id: LegacyID
    name: Label


class Batch(Input):
    id: LegacyID
    name: Label
    place_id: LegacyID
    qty: Quantity
    unit: LegacyUnit
    expiry: Expiry | None
    barcode: Label | None = None


class ReminderLink(Input):
    id: LegacyID
    med_id: LegacyID


class Purchase(Input):
    id: LegacyID
    med_id: LegacyID
    date: CalendarDate
    at: ArchiveInstant | None = None
    name: Label
    qty: Annotated[Quantity, AfterValidator(positive)]
    unit: LegacyUnit
    kind: Literal["purchase", "refill"]


class Intake(ReminderLink):
    rem_id: LegacyID
    date: CalendarDate
    at: ArchiveInstant | None = None
    time: ClockTime
    qty: Annotated[Quantity, AfterValidator(positive)]


class Barcode(Input):
    barcode: Label
    name: Label
    unit: LegacyUnit


def keyed(rows, key):
    keys = [getattr(row, key) for row in rows]
    if len(set(keys)) != len(keys):
        raise ValueError("Duplicate identifier")
    return set(keys)


def version_number(value):
    if type(value) is not int:
        raise ValueError("Expected an integer protocol version")
    return value


class Plan(Input):
    version: Annotated[Literal[1], BeforeValidator(version_number)]
    source: Literal["timed.mvp.v2", "timed.mvp.v2.backup", "timed.web.guest.v1"]
    profile_id: LegacyID
    source_sha256: Digest
    places: list[Place] = Field(max_length=50)
    batches: list[Batch] = Field(max_length=150)
    reminders: list[ReminderLink] = Field(max_length=300)
    purchases: list[Purchase] = Field(max_length=1000)
    intakes: list[Intake] = Field(max_length=1000)
    barcodes: list[Barcode] = Field(max_length=250)
    fiscal_receipts: list[Digest] = Field(max_length=500)

    @model_validator(mode="after")
    def references(self):
        if not (self.places or self.batches or self.purchases or self.intakes or self.barcodes or self.fiscal_receipts):
            raise ValueError("Empty plan")
        places = keyed(self.places, "id")
        batches = keyed(self.batches, "id")
        keyed(self.reminders, "id")
        keyed(self.purchases, "id")
        keyed(self.intakes, "id")
        keyed(self.barcodes, "barcode")
        reminders = {row.id: row.med_id for row in self.reminders}
        if (any(row.place_id not in places for row in self.batches)
                or any(med not in batches for med in reminders.values())
                or any(row.med_id not in batches for row in self.purchases)
                or any(reminders.get(row.rem_id) != row.med_id for row in self.intakes)):
            raise ValueError("Invalid reference")
        if (len(set(self.fiscal_receipts)) != len(self.fiscal_receipts)
                or len({(row.rem_id, row.date) for row in self.intakes}) != len(self.intakes)):
            raise ValueError("Duplicate history")
        return self


class Confirmation(Input):
    confirmation: Annotated[str, StringConstraints(strict=True, min_length=1, max_length=2048)]
    plan: Plan


def fail(status: int, reason: str):
    return HTTPException(status, reason, headers=NO_STORE)


def unique_object(fields):
    result = dict(fields)
    if len(fields) != len(result):
        raise ValueError("Repeated JSON property")
    return result


def invalid_constant(_value):
    raise ValueError("Invalid JSON number")


def parse_body(raw, model):
    parsed = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=invalid_constant)
    return model.model_validate(parsed)


async def body(request: Request, model):
    if request.headers.get("content-type", "").split(";", 1)[0].lower() != "application/json":
        raise fail(415, "json_required")
    raw = bytearray()
    try:
        async with timeout(BODY_TIMEOUT_SECONDS):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > MAX_BYTES:
                    raise fail(413, "payload_too_large")
                raw.extend(chunk)
        return await run_in_threadpool(parse_body, raw, model)
    except TimeoutError:
        raise fail(408, "body_read_timeout") from None
    except (ValueError, RecursionError, ClientDisconnect):
        # Never echo validation inputs or user-controlled property names.
        raise fail(422, "invalid_plan") from None


def enabled(request: Request):
    if not request.app.state.legacy_import_enabled:
        raise fail(404, "legacy_import_unavailable")


@contextmanager
def scoped(request, household_id, cabinet_id, *, write=False, identity=None):
    accounts = get_accounts(request)
    scope = {"household": household_id, "cabinet": cabinet_id}
    try:
        if identity is None:
            identity = request_identity(request, accounts, writing=write)
        with accounts.transaction(identity) as session:
            def owner():
                return session.scalar(text("""
                    SELECT app.actor() FROM app.households h JOIN app.cabinets c ON c.household_id=h.id
                    WHERE h.id=:household AND c.id=:cabinet AND c.deleted_at IS NULL
                        AND h.personal_owner=app.actor() AND app.allowed(h.id, :write)
                """), {**scope, "write": write})

            actor = owner()
            if actor is None:
                raise fail(404, "personal_cabinet_not_found")
            if write:
                if not request.app.state.schema_contract.holds(session):
                    raise fail(503, "schema_incompatible")
                session.execute(text("SET LOCAL transaction_timeout = '12s'"))
                session.execute(text("SELECT app.lock_group(:household)"), scope)
                accounts.require_active(session, identity, lock=True)
                if owner() != actor:
                    raise fail(404, "personal_cabinet_not_found")
            yield session, {**scope, "owner": actor}
            if write:
                accounts.require_active(session, identity)
                if owner() != actor:
                    raise fail(404, "personal_cabinet_not_found")
    except SQLAlchemyError as error:
        if isinstance(error, DBAPIError) and getattr(error.orig, "sqlstate", None) == "42501":
            raise fail(404, "personal_cabinet_not_found") from None
        raise fail(503, "legacy_import_unavailable") from None


def digest(plan):
    return sha256(encode(plan.model_dump(mode="json")).encode()).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def existing(session, scope):
    return session.execute(text("""
        SELECT id, cabinet_id, plan_hash, receipt FROM app.legacy_imports WHERE owner_id=:owner
    """), scope).one_or_none()


def empty(session, scope):
    if session.scalar(text("""
        SELECT EXISTS (SELECT FROM app.places WHERE household_id=:household AND cabinet_id=:cabinet AND deleted_at IS NULL)
            OR EXISTS (SELECT FROM app.batches WHERE household_id=:household AND cabinet_id=:cabinet AND deleted_at IS NULL)
            OR EXISTS (SELECT FROM app.items WHERE household_id=:household AND deleted_at IS NULL)
    """), scope):
        raise fail(409, "cabinet_not_empty")


def archive_plan(request, plan):
    history = plan.model_dump(mode="json", include={"purchases", "intakes", "barcodes", "fiscal_receipts"})
    days = request.app.state.legacy_archive_retention_days
    if any(history.values()) and days is None:
        raise fail(409, "archive_policy_required")
    return history, days


def target_cursor(session, scope):
    return session.scalar(text("SELECT cursor FROM app.households WHERE id=:household"), scope)


def summary(plan, history):
    totals = {}
    for row in plan.batches:
        totals[row.unit] = totals.get(row.unit, Decimal(0)) + Decimal(row.qty)
    return {"places": len(plan.places), "batches": len(plan.batches),
            "opening_movements": sum(Decimal(row.qty) > 0 for row in plan.batches),
            "totals": {unit: format(qty, "f") for unit, qty in totals.items()},
            "reminders_left_local": len(plan.reminders),
            "archive": {key: len(rows) for key, rows in history.items()}}


def binding(scope, plan, days, cursor):
    return {"purpose": "timed-legacy-import-v1", "actor": str(scope["owner"]), "group": str(scope["household"]),
            "cabinet": str(scope["cabinet"]), "plan_hash": digest(plan), "archive_days": days, "target_cursor": cursor}


def prepare(request, household_id, cabinet_id, plan, identity):
    with scoped(request, household_id, cabinet_id, write=True, identity=identity) as (session, scope):
        if existing(session, scope) is not None:
            raise fail(409, "already_imported")
        empty(session, scope)
        history, days = archive_plan(request, plan)
        claims = {**binding(scope, plan, days, target_cursor(session, scope)),
                  "id": str(uuid4()), "until": int(time.time()) + CONFIRMATION_SECONDS}
        confirmation = get_accounts(request).cipher.encrypt(encode(claims).encode()).decode()
        return {"confirmation": confirmation, "import_id": claims["id"], "summary": summary(plan, history),
                "archive_days": days if any(history.values()) else None}


def legacy_id(import_id, kind, source_id):
    return uuid5(import_id, f"{kind}:{source_id}")


def apply_plan(session, scope, import_id, plan):
    def stable(kind, source_id):
        return legacy_id(import_id, kind, source_id)

    def apply(command):
        if execute_command(session, scope["household"], command, expiry_origin="legacy").status != "applied":
            raise fail(409, "inventory_command_rejected")

    for row in plan.places:
        apply(CreatePlace(kind="place.create", entity_id=stable("place", row.id), cabinet_id=scope["cabinet"],
                          command_id=stable("place-command", row.id), name=row.name))
    for row in plan.batches:
        apply(CreateItem(kind="item.create", entity_id=stable("item", row.id), batch_id=stable("batch", row.id),
                         cabinet_id=scope["cabinet"], command_id=stable("batch-command", row.id),
                         unit=UNIT_CODES[row.unit], display_name=row.name,
                         batch=BatchInput(place_id=stable("place", row.place_id), opening_quantity=row.qty,
                                          expiry=row.expiry, local_barcode=row.barcode)))

    actual_places = dict(session.execute(text("""
        SELECT id,name FROM app.places WHERE household_id=:household AND cabinet_id=:cabinet AND deleted_at IS NULL
    """), scope).tuples().all())
    if actual_places != {stable("place", row.id): row.name for row in plan.places}:
        raise fail(503, "inventory_reconciliation_failed")
    actual_batches = {
        row.id: tuple(row)[1:] for row in session.execute(text("""
            SELECT b.id,b.item_id,b.place_id,b.display_name,b.unit,b.balance,b.local_barcode,
                b.expires_on,b.expiry_precision,i.unit,i.display_name,
                count(m.id),count(m.id) FILTER (WHERE m.kind='opening'),COALESCE(sum(m.delta),0)
            FROM app.batches b JOIN app.items i ON i.household_id=b.household_id AND i.id=b.item_id
            LEFT JOIN app.movements m ON m.household_id=b.household_id AND m.batch_id=b.id
            WHERE b.household_id=:household AND b.cabinet_id=:cabinet AND b.deleted_at IS NULL AND i.deleted_at IS NULL
            GROUP BY b.id,i.id
        """), scope)
    }
    expected_batches = {}
    for row in plan.batches:
        quantity = Decimal(row.qty)
        unit = UNIT_CODES[row.unit]
        expected_batches[stable("batch", row.id)] = (
            stable("item", row.id), stable("place", row.place_id), row.name, unit, quantity, row.barcode,
            row.expiry.as_date() if row.expiry else None, row.expiry.precision if row.expiry else None,
            unit, row.name, int(quantity > 0), int(quantity > 0), quantity
        )
    if actual_batches != expected_batches:
        raise fail(503, "inventory_reconciliation_failed")


def commit(request, household_id, cabinet_id, submission, identity):
    plan = submission.plan
    accounts = get_accounts(request)
    try:
        claims = json.loads(accounts.cipher.decrypt(submission.confirmation.encode()))
        import_id = UUID(claims.pop("id"))
        until = claims.pop("until")
    except (InvalidToken, ValueError, KeyError, TypeError, AttributeError):
        raise fail(409, "confirmation_invalid") from None
    with scoped(request, household_id, cabinet_id, write=True, identity=identity) as (session, scope):
        previous = existing(session, scope)
        # A completed retry works even after expiry or a retention configuration change.
        if claims != binding(scope, plan, claims.get("archive_days"), claims.get("target_cursor")):
            raise fail(409, "confirmation_changed")
        if previous is not None:
            if previous.id == import_id and previous.cabinet_id == cabinet_id and previous.plan_hash == claims["plan_hash"]:
                return previous.receipt
            raise fail(409, "already_imported")
        history, days = archive_plan(request, plan)
        if until <= time.time() or claims["archive_days"] != days:
            raise fail(409, "confirmation_expired")
        empty(session, scope)
        if claims["target_cursor"] != target_cursor(session, scope):
            raise fail(409, "confirmation_changed")
        apply_plan(session, scope, import_id, plan)
        receipt = {"status": "applied", "import_id": str(import_id), "summary": summary(plan, history)}
        session.execute(text("""
            INSERT INTO app.legacy_imports(id,owner_id,household_id,cabinet_id,plan_hash,receipt)
            VALUES (:id,:owner,:household,:cabinet,:plan_hash,CAST(:receipt AS jsonb))
        """), {**scope, "id": import_id, "plan_hash": claims["plan_hash"], "receipt": encode(receipt)})
        if any(history.values()):
            session.execute(text("""
                INSERT INTO app.legacy_history(import_id,owner_id,household_id,expires_at,history)
                VALUES (:id,:owner,:household,statement_timestamp() + :days * interval '24 hours',CAST(:history AS jsonb))
            """), {**scope, "id": import_id, "days": days, "history": encode(history)})
        return receipt


async def submit(request, response, household_id, cabinet_id, model, operation, *, require_import=True):
    if require_import:
        enabled(request)
    limiter = request.app.state.legacy_import_limiter
    try:
        limiter.acquire_nowait()
    except WouldBlock:
        raise fail(503, "legacy_import_busy") from None
    try:
        accounts = get_accounts(request)
        identity = await run_in_threadpool(request_identity, request, accounts, writing=True)
        data = await body(request, model)
        response.headers.update(NO_STORE)
        return await run_in_threadpool(operation, request, household_id, cabinet_id, data, identity)
    except SQLAlchemyError:
        raise fail(503, "legacy_import_unavailable") from None
    finally:
        limiter.release()


@router.post("/preview", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {}}}})
async def preview(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Plan, prepare)


@router.post("", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {}}}})
async def apply(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Confirmation, commit)


@router.get("")
def status(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    with scoped(request, household_id, cabinet_id) as (session, scope):
        record = existing(session, scope)
        if record is None or record.cabinet_id != cabinet_id:
            raise fail(404, "import_not_found")
        response.headers.update(NO_STORE)
        return record.receipt


@router.get("/history")
def history(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    with scoped(request, household_id, cabinet_id) as (session, scope):
        row = session.execute(text("""
            SELECT h.history, h.expires_at FROM app.legacy_history h JOIN app.legacy_imports i ON i.id=h.import_id
            WHERE h.owner_id=:owner AND h.household_id=:household AND i.cabinet_id=:cabinet
        """), scope).mappings().one_or_none()
        if row is None:
            raise fail(404, "history_not_found")
        response.headers.update(NO_STORE)
        return dict(row)


@router.delete("/history", status_code=204)
def delete_history(request: Request, household_id: UUID, cabinet_id: UUID):
    with scoped(request, household_id, cabinet_id, write=True) as (session, scope):
        record = existing(session, scope)
        if record is not None and record.cabinet_id == cabinet_id:
            session.execute(text("SELECT app.delete_own_legacy_history(:id,:household)"), {**scope, "id": record.id})
    return Response(status_code=204, headers=NO_STORE)
