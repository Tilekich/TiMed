"""Transfer local reminders of an activated cabinet, without touching the stock ledger."""

from decimal import Decimal
from hashlib import sha256
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Request, Response
from pydantic import Field, model_validator
from sqlalchemy import text

from timed.inventory.changes import CommandFailure
from timed.inventory.models import (
    MAX_ANSWERS, CalendarDate, ClockTime, Dose, Input, LaterFields, NewSlot, ZoneName,
)
from timed.inventory.routes import SCHEDULE_REFUSALS
from timed.inventory.schedule import (
    MAX_ACTIVE_SLOTS, add_plan, day_start, debits_by_hand, load_zone, taken_today, today,
)
from timed.legacy_cutover import browser_matches, require_origin, require_record
from timed.legacy_import import LegacyID, Plan, digest, encode, fail, legacy_id, scoped, submit

router = APIRouter(prefix="/v1/households/{household_id}/cabinets/{cabinet_id}/legacy-schedule",
                   tags=["legacy schedule"])


class Reminder(Input):
    id: LegacyID
    time: ClockTime


class Group(Input):
    """Times of one medicine with one dose become one server plan."""
    dose: Dose
    reminders: list[Reminder] = Field(min_length=1, max_length=MAX_ACTIVE_SLOTS)


class ShownMark(Input):
    id: UUID
    # Zero for a dose that was counted during an earlier transfer.
    version: int = Field(strict=True, ge=0, le=2**63 - 1)


class Transfer(LaterFields):
    later = ("marks",)
    command_id: UUID
    plan: Plan
    zone: ZoneName
    starts_on: CalendarDate
    groups: list[Group] = Field(min_length=1, max_length=MAX_ACTIVE_SLOTS)
    # Doses of the first day that the user says the imported balance already reflects.
    already_counted: list[LegacyID] = Field(max_length=MAX_ACTIVE_SLOTS)
    history: Literal["all", "transition_day"]
    # Today's manual decreases of these medicines that the user has seen while answering.
    debits: list[UUID] = Field(default_factory=list, max_length=MAX_ANSWERS)
    # Doses of today that the user has seen in the server schedule. Missing means that none were shown.
    marks: list[ShownMark] | None = Field(default=None, max_length=MAX_ANSWERS)

    @model_validator(mode="after")
    def references(self):
        medicines = {row.id: row.med_id for row in self.plan.reminders}
        chosen = [row.id for group in self.groups for row in group.reminders]
        if len(chosen) > MAX_ACTIVE_SLOTS or len(set(chosen)) != len(chosen) or not set(chosen) <= set(medicines):
            raise ValueError("Unknown or repeated reminder")
        for group in self.groups:
            if (len({medicines[row.id] for row in group.reminders}) != 1
                    or len({row.time for row in group.reminders}) != len(group.reminders)):
                raise ValueError("A plan holds distinct times of one medicine")
        counted = set(self.already_counted)
        if len(counted) != len(self.already_counted) or not counted <= set(chosen):
            raise ValueError("Unknown or repeated counted dose")
        if any(row.rem_id in counted and row.date == self.starts_on for row in self.plan.intakes):
            raise ValueError("The dose already has a local mark")
        return self


class Source(Input):
    plan: Plan
    zone: ZoneName


class Settlement(Input):
    command_id: UUID


def require_active(request, session, scope, plan=None):
    require_origin(request)
    imported = require_record(session, scope)
    if not browser_matches(request, imported):
        raise fail(409, "legacy_cutover_required")
    if plan is not None and imported.plan_hash != digest(plan):
        raise fail(409, "cutover_plan_changed")
    return imported


def recorded(session, scope):
    return session.execute(text("""
        SELECT request_hash, status FROM sync.commands
        WHERE id = :command AND household_id = :household AND actor_id = app.actor()
    """), scope).one_or_none()


def register(session, scope, request_hash):
    return session.scalar(text("""
        INSERT INTO sync.commands (id, household_id, actor_id, request_hash, status)
        VALUES (:command, :household, app.actor(), :digest, 'pending')
        ON CONFLICT (id) DO NOTHING RETURNING true
    """), {**scope, "digest": request_hash})


def selected_marks(data):
    """The first day always moves: its marks prevent a second debit. Later ones cannot be trusted."""
    chosen = {row.id for group in data.groups for row in group.reminders}
    marks = [row for row in data.plan.intakes if row.rem_id in chosen]
    kept = [row for row in marks if row.date == data.starts_on or (data.history == "all" and row.date < data.starts_on)]
    return kept, len(marks) - len(kept)


def transfer(request, household_id, cabinet_id, data, identity):
    marks, left = selected_marks(data)
    receipt = {
        "status": "applied", "command_id": str(data.command_id), "plans": len(data.groups),
        "times": sum(len(group.reminders) for group in data.groups),
        "imported_marks": len(marks), "declared_marks": len(data.already_counted), "marks_left": left,
    }
    with scoped(request, household_id, cabinet_id, write=True, identity=identity) as (session, scope):
        imported = require_active(request, session, scope, data.plan)
        scope |= {"command": data.command_id, "import": imported.id}
        request_hash = sha256(encode({"purpose": "legacy-schedule-v1", "household": str(household_id),
                                      "cabinet": str(cabinet_id),
                                      **data.model_dump(mode="json", exclude={"command_id"})}).encode()).hexdigest()
        previous = recorded(session, scope)
        if previous is not None:
            # A completed transfer answers the same way later: after midnight and in any mode.
            if previous.status == "applied" and previous.request_hash == request_hash:
                return receipt
            raise fail(409, "command_not_applied" if previous.status == "rejected" else "command_id_conflict")
        mode = request.app.state.schedule_mode
        if mode != "on":
            raise fail(404 if mode == "off" else 409, SCHEDULE_REFUSALS[mode])
        if not register(session, scope, request_hash):
            raise fail(409, "command_id_conflict")
        try:
            zone = load_zone(session, data.zone)
            if data.starts_on != today(zone):
                raise fail(409, "transition_day_changed")
            slots = {row.id: legacy_id(imported.id, "slot", row.id) for group in data.groups for row in group.reminders}
            if session.scalar(text("SELECT EXISTS (SELECT FROM app.transferred_slots WHERE slot_id = ANY(:slots))"),
                              {"slots": list(slots.values())}):
                raise fail(409, "already_transferred")
            medicines = {row.id: row.med_id for row in data.plan.reminders}
            items = {legacy_id(imported.id, "item", medicines[name]) for name in slots}
            debits = debits_by_hand(session, household_id, day_start(zone))
            if not {row.id for row in debits if row.item_id in items} <= set(data.debits):
                # The answers about today were given without knowing of this decrease.
                raise fail(409, "manual_debits_changed")
            marked = {(row.id, row.version) for row in taken_today(session, household_id, list(items), zone)}
            if marked != {(row.id, row.version) for row in data.marks or []}:
                # Marked or withdrawn meanwhile: whether a reminder is the same dose has to be answered anew.
                raise fail(409, "marks_changed")
            for group in data.groups:
                first = min(row.id for row in group.reminders)
                add_plan(session, scope, legacy_id(imported.id, "schedule", first),
                         legacy_id(imported.id, "item", medicines[first]), Decimal(group.dose), data.starts_on, None,
                         data.zone, "private", [NewSlot(id=slots[row.id], local_time=row.time) for row in group.reminders])
        except CommandFailure as error:
            # The whole transfer rolls back, so the user can correct it and send again.
            raise fail(409, "item_unavailable" if error.reason == "not_found" else error.reason) from None
        session.execute(text("""
            INSERT INTO app.transferred_slots (slot_id, household_id, import_id, owner_id)
            VALUES (:slot, :household, :import, :owner)
        """), [{**scope, "slot": slot} for slot in slots.values()])
        chosen = {row.id: (row, group.dose) for group in data.groups for row in group.reminders}
        rows = [{**scope, "id": legacy_id(imported.id, "mark", row.id), "slot": slots[row.rem_id], "day": row.date,
                 "time": row.time, "quantity": Decimal(row.qty), "marked": row.at, "origin": "imported"} for row in marks]
        for reminder_id in data.already_counted:
            reminder, dose = chosen[reminder_id]
            rows.append({**scope, "id": legacy_id(imported.id, "declared", reminder_id), "slot": slots[reminder_id],
                         "day": data.starts_on, "time": reminder.time, "quantity": Decimal(dose), "marked": None,
                         "origin": "declared"})
        if rows:
            session.execute(text("""
                INSERT INTO app.prior_intakes (id, household_id, slot_id, import_id, owner_id, local_day, local_time,
                                               quantity, marked_at, origin)
                VALUES (:id, :household, :slot, :import, :owner, :day, CAST(:time AS time), :quantity, :marked, :origin)
            """), rows)
        session.execute(text("""
            UPDATE sync.commands SET status = 'applied' WHERE id = :command AND household_id = :household
        """), scope)
    return receipt


def progress(request, household_id, cabinet_id, data, identity):
    """Which reminders have moved, and which decreases of today the user has to explain."""
    with scoped(request, household_id, cabinet_id, identity=identity) as (session, scope):
        imported = require_active(request, session, scope, data.plan)
        try:
            zone = load_zone(session, data.zone)
            since = day_start(zone)
        except CommandFailure as error:
            raise fail(409, error.reason) from None
        debits = debits_by_hand(session, household_id, since)
        medicines = {legacy_id(imported.id, "item", row.id): row.id for row in data.plan.batches}
        taken = taken_today(session, household_id, list(medicines), zone)
        moved = set(session.scalars(text("SELECT slot_id FROM app.transferred_slots WHERE import_id = :id"),
                                    {"id": imported.id}))
    return {
        "import_id": str(imported.id),
        "transferred": [row.id for row in data.plan.reminders if legacy_id(imported.id, "slot", row.id) in moved],
        "debits": [{"id": str(row.id), "med_id": medicines[row.item_id], "quantity": format(row.quantity, "f"),
                    "occurred_at": row.occurred_at.isoformat()} for row in debits if row.item_id in medicines],
        # Doses of today that a server plan of the same medicine already holds.
        "taken_today": [{"id": str(row.id), "version": row.version, "med_id": medicines[row.item_id],
                         "local_day": row.local_day.isoformat(), "time": f"{row.local_time:%H:%M}",
                         "quantity": format(row.quantity, "f")} for row in taken],
    }


def settle(request, household_id, cabinet_id, data, identity):
    """Close an unanswered transfer: it has either applied already or never will."""
    with scoped(request, household_id, cabinet_id, write=True, identity=identity) as (session, scope):
        require_active(request, session, scope)
        scope |= {"command": data.command_id}
        previous = recorded(session, scope)
        if previous is None:
            if not register(session, scope, sha256(f"retired:{data.command_id}".encode()).hexdigest()):
                raise fail(409, "command_id_conflict")
            session.execute(text("""
                UPDATE sync.commands SET status = 'rejected' WHERE id = :command AND household_id = :household
            """), scope)
        applied = previous is not None and previous.status == "applied"
    return {"command_id": str(data.command_id), "status": "applied" if applied else "not_applied"}


@router.post("", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {}}}})
async def apply(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Transfer, transfer, require_import=False)


@router.post("/status", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {}}}})
async def status(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Source, progress, require_import=False)


@router.post("/resolve", openapi_extra={"requestBody": {"required": True, "content": {"application/json": {}}}})
async def resolve(request: Request, response: Response, household_id: UUID, cabinet_id: UUID):
    return await submit(request, response, household_id, cabinet_id, Settlement, settle, require_import=False)
