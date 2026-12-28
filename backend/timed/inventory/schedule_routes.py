"""Read plans, doses by day and the history of one dose."""

from datetime import date, timedelta
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, BeforeValidator
from sqlalchemy import text

from timed.inventory.commands import require_cabinet
from timed.inventory.models import UTCInstant, Visibility, iso_date
from timed.inventory.routes import _NO_STORE, _not_found, _transaction
from timed.inventory.schedule import (
    FIRST_DAY, LAST_DAY, OWN_SLOTS, START_WINDOW, day_start, debits_by_hand, due_at, intake_id, open_debits, today,
)

router = APIRouter(prefix="/v1/households/{household_id}", tags=["schedule"])
MAX_DAYS = 31
EVENTS_PAGE = 200
Day = Annotated[date, BeforeValidator(iso_date)]


class Slot(BaseModel):
    id: UUID
    local_time: str
    remind_before_min: int | None
    starts_on: date
    ends_on: date | None
    # Set only for a time with a first day of its own: such a time was added to the plan later.
    added_on: date | None
    # The earliest day it may end on without losing history; null means that nothing was ever marked.
    earliest_end: date | None
    version: int


class Plan(BaseModel):
    id: UUID
    item_id: UUID
    display_name: str
    unit: str
    dose: Decimal
    starts_on: date
    ends_on: date | None
    earliest_end: date | None
    zone: str
    today: date
    visibility: Visibility
    own: bool
    editable: bool
    version: int
    # Stock of this medicine decreased by hand today: possibly the same dose. Only for one's own plan.
    debited_today: Decimal | None
    slots: list[Slot]


class Plans(BaseModel):
    mode: Literal["read_only", "on"]
    items: list[Plan]


class Intake(BaseModel):
    id: UUID
    slot_id: UUID
    plan_id: UUID
    item_id: UUID
    display_name: str
    unit: str
    quantity: Decimal
    local_day: date
    local_time: str
    due_at: UTCInstant
    # An unmarked dose is not a missed one: only the user can say that it was missed.
    state: Literal["unmarked", "taken", "missed", "counted_before"]
    # server: marked here; imported: found in local history; declared: stated during the transfer.
    origin: Literal["server", "imported", "declared"] | None
    marked_at: UTCInstant | None
    batch_id: UUID | None
    # How much of an earlier decrease made by hand this dose has replaced; shown only to its owner.
    replaced_debit: Decimal | None
    version: int
    # False for a day the plan no longer covers: only its history remains.
    in_plan: bool
    own: bool
    editable: bool


class Intakes(BaseModel):
    items: list[Intake]


class ManualDebit(BaseModel):
    id: UUID
    batch_id: UUID
    display_name: str
    unit: str
    quantity: Decimal
    occurred_at: UTCInstant
    # Whether the user may say that this decrease was the dose itself.
    countable: bool


class ManualDebits(BaseModel):
    items: list[ManualDebit]


class IntakeEvent(BaseModel):
    version: int
    previous: Literal["unmarked", "taken", "missed"] | None
    state: Literal["unmarked", "taken", "missed"]
    marked_at: UTCInstant | None
    recorded_at: UTCInstant


class IntakeEvents(BaseModel):
    """Newest first. `next_before` continues with older ones."""
    items: list[IntakeEvent]
    next_before: int | None


def require_schedule(request: Request) -> None:
    if request.app.state.schedule_mode == "off":
        raise HTTPException(404, "schedule_unavailable", headers=_NO_STORE)


def _slots(session, household_id: UUID):
    """RLS leaves the actor's plans and those another member has shared."""
    return session.execute(text(f"""
        SELECT p.id AS plan_id, p.item_id, i.display_name, p.unit, p.dose, p.zone, p.visibility,
               p.starts_on, p.ends_on, p.version AS plan_version, p.for_account = app.actor() AS own,
               p.for_account = app.actor() AND app.allowed(p.household_id, true) AS editable,
               s.id AS slot_id, s.local_time, s.remind_before_min, s.version,
               {FIRST_DAY} AS first_day, {LAST_DAY} AS last_day, s.starts_on AS added_on,
               greatest((SELECT max(o.local_day) FROM app.occurrences o WHERE o.slot_id = s.id),
                        (SELECT max(x.local_day) FROM app.prior_intakes x WHERE x.slot_id = s.id)) AS latest_mark
        FROM app.plans p JOIN app.items i ON i.household_id = p.household_id AND i.id = p.item_id
        LEFT JOIN app.slots s ON s.household_id = p.household_id AND s.plan_id = p.id AND s.deleted_at IS NULL
        WHERE p.household_id = :household AND p.deleted_at IS NULL
        ORDER BY p.starts_on, p.id, s.local_time, s.id
    """), {"household": household_id}).all()


@router.get("/plans")
def plans(request: Request, response: Response, household_id: UUID,
          status: Literal["active", "all"] = "active") -> Plans:
    require_schedule(request)
    with _transaction(request, household_id) as session:
        rows = _slots(session, household_id)
        starts = {name: day_start(ZoneInfo(name)) for name in {row.zone for row in rows if row.own}}
        debits = debits_by_hand(session, household_id, min(starts.values())) if starts else []
    writable = request.app.state.schedule_mode == "on"
    result: dict[UUID, Plan] = {}
    for row in rows:
        plan = result.get(row.plan_id)
        if plan is None:
            day = today(ZoneInfo(row.zone))
            if status == "active" and row.ends_on is not None and row.ends_on < day:
                continue
            plan = result[row.plan_id] = Plan(
                id=row.plan_id, item_id=row.item_id, display_name=row.display_name, unit=row.unit, dose=row.dose,
                starts_on=row.starts_on, ends_on=row.ends_on, earliest_end=None, zone=row.zone, today=day,
                visibility=row.visibility, own=row.own, editable=row.editable and writable, version=row.plan_version,
                debited_today=sum((debit.quantity for debit in debits if debit.item_id == row.item_id
                                   and debit.occurred_at >= starts[row.zone]), Decimal(0)) if row.own else None,
                slots=[],
            )
        if row.slot_id is not None:
            earliest = max(row.first_day, row.latest_mark) if row.own and row.latest_mark else None
            if earliest is not None:
                plan.earliest_end = max(earliest, plan.earliest_end or earliest)
            plan.slots.append(Slot(id=row.slot_id, local_time=f"{row.local_time:%H:%M}",
                                   remind_before_min=row.remind_before_min, starts_on=row.first_day,
                                   ends_on=row.last_day, added_on=row.added_on, earliest_end=earliest, version=row.version))
    response.headers.update(_NO_STORE)
    return Plans(mode=request.app.state.schedule_mode, items=list(result.values()))


@router.get("/intakes")
def intakes(request: Request, response: Response, household_id: UUID,
            first: Annotated[Day, Query(alias="from")], last: Annotated[Day, Query(alias="to")]) -> Intakes:
    require_schedule(request)
    if not timedelta(0) <= last - first < timedelta(days=MAX_DAYS) or last > date.today() + timedelta(days=366):
        raise HTTPException(422, "Request between 1 and 31 days, at most a year ahead", headers=_NO_STORE)
    params = {"household": household_id, "first": first, "last": last}
    with _transaction(request, household_id) as session:
        slots = {row.slot_id: row for row in _slots(session, household_id) if row.slot_id is not None}
        marks = {(row.slot_id, row.local_day): row for row in session.execute(text("""
            SELECT o.slot_id, o.local_day, o.due_at, o.state, o.marked_at, o.version, m.batch_id,
                (SELECT nullif(sum(x.delta), 0) FROM app.movements x WHERE x.household_id = m.household_id
                   AND x.command_id = m.command_id AND x.id <> m.id) AS replaced_debit
            FROM app.occurrences o LEFT JOIN app.movements m ON m.household_id = o.household_id
              AND m.occurrence_id = o.id AND m.kind = 'take'
              AND NOT EXISTS (SELECT FROM app.movements r WHERE r.reverses = m.id)
            WHERE o.household_id = :household AND o.local_day BETWEEN :first AND :last AND o.deleted_at IS NULL
        """), params)}
        prior = {(row.slot_id, row.local_day): row for row in session.execute(text("""
            SELECT slot_id, local_day, local_time, quantity, marked_at, origin FROM app.prior_intakes
            WHERE household_id = :household AND local_day BETWEEN :first AND :last
        """), params) if row.slot_id in slots}
    writable = request.app.state.schedule_mode == "on"
    # Marks made before the transfer, and undone ones, stay visible even outside the days of the plan.
    doses = set(prior) | {key for key in marks if key[0] in slots}
    for slot in slots.values():
        start, end = max(first, slot.first_day), min(last, slot.last_day or last)
        doses.update((slot.slot_id, start + timedelta(days=offset)) for offset in range((end - start).days + 1))
    result = []
    for slot_id, day in doses:
        slot, mark, before = slots[slot_id], marks.get((slot_id, day)), prior.get((slot_id, day))
        clock = before.local_time if before else slot.local_time
        marked = mark is not None and mark.state != "pending"
        in_plan = slot.first_day <= day and (slot.last_day is None or day <= slot.last_day)
        result.append(Intake(
            id=intake_id(slot_id, day), slot_id=slot_id, plan_id=slot.plan_id, item_id=slot.item_id,
            display_name=slot.display_name, unit=slot.unit, quantity=before.quantity if before else slot.dose,
            local_day=day, local_time=f"{clock:%H:%M}",
            due_at=mark.due_at if mark else due_at(day, clock, ZoneInfo(slot.zone)),
            state="counted_before" if before else mark.state if marked else "unmarked",
            origin=before.origin if before else "server" if marked else None,
            marked_at=before.marked_at if before else mark.marked_at if mark else None,
            batch_id=mark.batch_id if mark else None, replaced_debit=mark.replaced_debit if mark else None,
            version=mark.version if mark else 0,
            in_plan=in_plan, own=slot.own, editable=writable and slot.editable and in_plan and before is None,
        ))
    result.sort(key=lambda row: (row.local_day, row.local_time, row.display_name, row.id))
    response.headers.update(_NO_STORE)
    return Intakes(items=result)


@router.get("/cabinets/{cabinet_id}/manual-debits")
def manual_debits(request: Request, response: Response, household_id: UUID, cabinet_id: UUID, slot_id: UUID,
                  local_day: Day) -> ManualDebits:
    """What has to be explained before this dose can be marked as taken."""
    require_schedule(request)
    with _transaction(request, household_id) as session:
        scope = {"household": household_id, "cabinet": cabinet_id, "slot": slot_id}
        require_cabinet(session, household_id, cabinet_id)
        slot = session.execute(text(f"""
            SELECT p.item_id, p.zone, s.local_time, {FIRST_DAY} AS first_day, {LAST_DAY} AS last_day
            FROM {OWN_SLOTS} AND s.id = :slot
        """), scope).one_or_none()
        if slot is None:
            raise _not_found()
        # The same days that can be marked, however long ago they were.
        if local_day < slot.first_day or (slot.last_day is not None and local_day > slot.last_day):
            raise HTTPException(422, "day_outside_plan", headers=_NO_STORE)
        if local_day > today(ZoneInfo(slot.zone)) + START_WINDOW:
            raise HTTPException(422, "future_day", headers=_NO_STORE)
        rows = open_debits(session, scope, slot, local_day)
    response.headers.update(_NO_STORE)
    return ManualDebits(items=[ManualDebit.model_validate(row, from_attributes=True) for row in rows])


@router.get("/intakes/{occurrence_id}/events")
def events(request: Request, response: Response, household_id: UUID, occurrence_id: UUID,
           before: Annotated[int | None, Query(ge=1, le=2**63 - 1)] = None) -> IntakeEvents:
    require_schedule(request)
    with _transaction(request, household_id) as session:
        rows = session.execute(text("""
            SELECT version, CASE previous WHEN 'pending' THEN 'unmarked' ELSE previous END AS previous,
                   CASE state WHEN 'pending' THEN 'unmarked' ELSE state END AS state, marked_at, recorded_at
            FROM app.intake_events WHERE household_id = :household AND occurrence_id = :occurrence
              AND (CAST(:before AS bigint) IS NULL OR version < :before)
            ORDER BY version DESC LIMIT :cap
        """), {"household": household_id, "occurrence": occurrence_id, "before": before,
               "cap": EVENTS_PAGE + 1}).mappings().all()
        if not rows:
            raise _not_found()
    response.headers.update(_NO_STORE)
    more = len(rows) > EVENTS_PAGE
    return IntakeEvents(items=rows[:EVENTS_PAGE], next_before=rows[EVENTS_PAGE - 1]["version"] if more else None)
