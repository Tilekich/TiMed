"""Plans, times and intakes. The caller holds the group lock and records the command."""

from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from uuid import UUID, uuid5
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import text
from sqlalchemy.orm import Session

from timed.inventory.changes import CommandFailure, add_movement, expect, set_expected
from timed.inventory.models import (
    AddSlot, CreatePlan, EndPlan, EndSlot, MarkIntake, NewSlot, RemindSlot, ScheduleCommand, SharePlan,
    TakeIntake, UndoIntake,
)

ERROR_STATUS = {
    "expired_batch": 409,
    "batch_archived": 409,
    "already_counted": 409,
    "time_in_use": 409,
    "plan_has_marks": 409,
    "invalid_transition": 409,
    "schedule_limit": 409,
    "schedule_unavailable": 409,
    "schedule_read_only": 409,
    "dose_marked_today": 409,
    "day_outside_plan": 422,
    "future_day": 422,
    "batch_mismatch": 422,
    "invalid_intake_id": 422,
    "invalid_taken_at": 422,
    "unknown_zone": 422,
}
MAX_ACTIVE_SLOTS = 50
START_WINDOW = timedelta(days=366)
CLOCK_SKEW = timedelta(minutes=5)
# greatest/least ignore NULL: a time without its own dates follows its plan.
FIRST_DAY = "greatest(p.starts_on, s.starts_on)"
LAST_DAY = "least(p.ends_on, s.ends_on)"
_OWN_SLOTS = """
    app.slots s JOIN app.plans p ON p.household_id = s.household_id AND p.id = s.plan_id
    WHERE p.household_id = :household AND p.for_account = app.actor()
      AND p.deleted_at IS NULL AND s.deleted_at IS NULL
"""


def now() -> datetime:
    return datetime.now(UTC)


def intake_id(slot_id: UUID, local_day: date) -> UUID:
    """Every client derives the same ID, so one dose can never become two records."""
    return uuid5(slot_id, local_day.isoformat())


def day_start(zone: ZoneInfo) -> datetime:
    return due_at(today(zone), time(), zone)


def debits_by_hand(session: Session, household_id: UUID, since: datetime):
    """Decreases made with the stock button. One of them may be a dose that is not marked yet."""
    return session.execute(text("""
        SELECT m.id, b.item_id, -m.delta AS quantity, m.occurred_at
        FROM app.movements m JOIN app.batches b ON b.household_id = m.household_id AND b.id = m.batch_id
        WHERE m.household_id = :household AND m.kind = 'adjust' AND m.delta < 0 AND m.occurred_at >= :since
        ORDER BY m.occurred_at, m.id
    """), {"household": household_id, "since": since}).all()


def due_at(local_day: date, local_time: time, zone: ZoneInfo) -> datetime:
    # fold=0 takes the first of a repeated hour and moves a skipped one forward.
    return datetime.combine(local_day, local_time, zone).astimezone(UTC)


def load_zone(session: Session, name: str) -> ZoneInfo:
    try:
        zone = ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise CommandFailure("unknown_zone") from None
    if not session.scalar(text("SELECT EXISTS (SELECT FROM pg_catalog.pg_timezone_names WHERE name = :name)"),
                          {"name": name}):
        raise CommandFailure("unknown_zone")
    return zone


def today(zone: ZoneInfo) -> date:
    return now().astimezone(zone).date()


def _own_plan(session: Session, scope: dict, plan_id: UUID):
    row = session.execute(text("""
        SELECT id, item_id, starts_on, ends_on, zone, version FROM app.plans
        WHERE household_id = :household AND id = :plan AND for_account = app.actor() AND deleted_at IS NULL
        FOR UPDATE
    """), {**scope, "plan": plan_id}).one_or_none()
    if row is None:
        raise CommandFailure("not_found")
    return row


def _own_slot(session: Session, scope: dict, slot_id: UUID):
    row = session.execute(text(f"""
        SELECT s.id, s.version, s.local_time, s.ends_on, p.item_id, p.dose, p.unit, p.zone,
               {FIRST_DAY} AS first_day, {LAST_DAY} AS last_day
        FROM {_OWN_SLOTS} AND s.id = :slot
        FOR UPDATE OF s
    """), {**scope, "slot": slot_id}).one_or_none()
    if row is None:
        raise CommandFailure("not_found")
    return row


def _add_slot(session: Session, scope: dict, plan_id: UUID, item_id: UUID, slot: NewSlot, first: date,
              last: date | None, starts_on: date | None = None) -> None:
    params = {**scope, "plan": plan_id, "item": item_id, "slot": slot.id, "time": slot.local_time,
              "first": first, "last": last, "starts": starts_on, "lead": slot.remind_before_min}
    # Only the user's own plans count: a refusal must not reveal another member's private plan.
    if session.scalar(text(f"""
        SELECT EXISTS (SELECT FROM {_OWN_SLOTS} AND p.item_id = :item AND s.local_time = CAST(:time AS time)
          AND {FIRST_DAY} <= COALESCE({LAST_DAY}, 'infinity')
          AND {FIRST_DAY} <= COALESCE(CAST(:last AS date), 'infinity')
          AND COALESCE({LAST_DAY}, 'infinity') >= CAST(:first AS date))
    """), params):
        raise CommandFailure("time_in_use")
    session.execute(text("""
        INSERT INTO app.slots (id, household_id, plan_id, local_time, remind_before_min, starts_on)
        VALUES (:slot, :household, :plan, CAST(:time AS time), :lead, :starts)
    """), params)


def _check_limit(session: Session, scope: dict) -> None:
    # One day of slack covers every time zone.
    active = session.scalar(text(f"""
        SELECT count(*) FROM {_OWN_SLOTS} AND COALESCE({LAST_DAY}, 'infinity') >= current_date - 1
    """), scope)
    if active > MAX_ACTIVE_SLOTS:
        raise CommandFailure("schedule_limit")


def add_plan(session: Session, scope: dict, plan_id: UUID, item_id: UUID, dose: Decimal, starts_on: date,
             ends_on: date | None, zone: str, visibility: str, slots: list[NewSlot]) -> None:
    """Shared by plan.create and by the transfer of local reminders."""
    created = session.scalar(text("""
        INSERT INTO app.plans (id, household_id, for_account, item_id, unit, dose, starts_on, ends_on, zone, visibility)
        SELECT :plan, :household, app.actor(), i.id, i.unit, :dose, :first, :last, :zone, :visibility
        FROM app.items i WHERE i.household_id = :household AND i.id = :item AND i.deleted_at IS NULL
        RETURNING id
    """), {**scope, "plan": plan_id, "item": item_id, "dose": dose, "first": starts_on, "last": ends_on,
           "zone": zone, "visibility": visibility})
    if created is None:
        raise CommandFailure("not_found")
    for slot in slots:
        _add_slot(session, scope, plan_id, item_id, slot, starts_on, ends_on)
    _check_limit(session, scope)


def _check_start(starts_on: date, zone: ZoneInfo) -> None:
    if abs(starts_on - today(zone)) > START_WINDOW:
        raise CommandFailure("day_outside_plan")


def _check_extra_dose(session: Session, scope: dict, item_id: UUID, starts_on: date, zone: ZoneInfo) -> None:
    """Moving a time after the dose was taken must not ask for that dose again today."""
    day = today(zone)
    if starts_on <= day and session.scalar(text(f"""
        SELECT EXISTS (SELECT FROM {_OWN_SLOTS} AND p.item_id = :item AND (
            EXISTS (SELECT FROM app.occurrences o WHERE o.slot_id = s.id AND o.local_day = :day AND o.state = 'taken')
            OR EXISTS (SELECT FROM app.prior_intakes x WHERE x.slot_id = s.id AND x.local_day = :day)))
    """), {**scope, "item": item_id, "day": day}):
        raise CommandFailure("dose_marked_today")


def _marks(session: Session, scope: dict, column: str, entity_id: UUID, after: date | None) -> bool:
    """With a day: taken, missed or counted doses after it. Without one: any trace that must survive."""
    return session.scalar(text(f"""
        SELECT EXISTS (SELECT FROM app.occurrences o JOIN app.slots s ON s.id = o.slot_id
            WHERE o.household_id = :household AND s.{column} = :target
              AND (CAST(:after AS date) IS NULL OR (o.local_day > :after AND o.state <> 'pending')))
          OR EXISTS (SELECT FROM app.prior_intakes x JOIN app.slots s ON s.id = x.slot_id
            WHERE x.household_id = :household AND s.{column} = :target
              AND (CAST(:after AS date) IS NULL OR x.local_day > :after))
    """), {**scope, "target": entity_id, "after": after})


def _remove_slot(session: Session, scope: dict, slot_id: UUID, version: int) -> None:
    set_expected(session, slot_id, version)
    session.execute(text("""
        UPDATE app.slots SET deleted_at = statement_timestamp() WHERE household_id = :household AND id = :slot
    """), {**scope, "slot": slot_id})


def _end_plan(session: Session, scope: dict, plan, base_version: int, last_day: date) -> None:
    if base_version != plan.version:
        raise CommandFailure("stale_version", plan.version)
    if plan.ends_on is not None and last_day > plan.ends_on:
        raise CommandFailure("day_outside_plan", plan.version)
    never_started = last_day < plan.starts_on
    if _marks(session, scope, "plan_id", plan.id, None if never_started else last_day):
        raise CommandFailure("plan_has_marks", plan.version)
    params = {**scope, "plan": plan.id, "last": last_day}
    if not never_started:
        set_expected(session, plan.id, plan.version)
        session.execute(text("""
            UPDATE app.plans SET ends_on = :last WHERE household_id = :household AND id = :plan
        """), params)
        return
    for slot in session.execute(text("""
        SELECT id, version FROM app.slots
        WHERE household_id = :household AND plan_id = :plan AND deleted_at IS NULL ORDER BY id
    """), params).all():
        _remove_slot(session, scope, slot.id, slot.version)
    set_expected(session, plan.id, plan.version)
    session.execute(text("""
        UPDATE app.plans SET deleted_at = statement_timestamp() WHERE household_id = :household AND id = :plan
    """), params)


def _create_plan(session: Session, scope: dict, command: CreatePlan) -> None:
    zone = load_zone(session, command.zone)
    _check_start(command.starts_on, zone)
    kept = set()
    if command.replaces is not None:
        old = _own_plan(session, scope, command.replaces.plan_id)
        if old.item_id != command.item_id:
            raise CommandFailure("not_found")
        last_day = command.starts_on - timedelta(days=1)
        if old.version != command.replaces.base_version:
            raise CommandFailure("stale_version", old.version)
        kept = set(session.scalars(text("""
            SELECT local_time FROM app.slots WHERE household_id = :household AND plan_id = :plan
              AND deleted_at IS NULL AND COALESCE(ends_on, 'infinity') >= CAST(:first AS date)
        """), {**scope, "plan": old.id, "first": command.starts_on}))
        if old.ends_on is None or old.ends_on > last_day:
            _end_plan(session, scope, old, command.replaces.base_version, last_day)
    if not command.additional_dose and any(time.fromisoformat(slot.local_time) not in kept for slot in command.slots):
        _check_extra_dose(session, scope, command.item_id, command.starts_on, zone)
    add_plan(session, scope, command.entity_id, command.item_id, Decimal(command.dose), command.starts_on,
             command.ends_on, command.zone, command.visibility, command.slots)


def _create_slot(session: Session, scope: dict, command: AddSlot) -> None:
    plan = _own_plan(session, scope, command.plan_id)
    if command.starts_on < plan.starts_on or (plan.ends_on is not None and command.starts_on > plan.ends_on):
        raise CommandFailure("day_outside_plan")
    zone = ZoneInfo(plan.zone)
    _check_start(command.starts_on, zone)
    if not command.additional_dose:
        _check_extra_dose(session, scope, plan.item_id, command.starts_on, zone)
    slot = NewSlot(id=command.entity_id, local_time=command.local_time, remind_before_min=command.remind_before_min)
    _add_slot(session, scope, plan.id, plan.item_id, slot, command.starts_on, plan.ends_on, command.starts_on)
    _check_limit(session, scope)


def _end_slot(session: Session, scope: dict, command: EndSlot) -> None:
    slot = _own_slot(session, scope, command.entity_id)
    if command.base_version != slot.version:
        raise CommandFailure("stale_version", slot.version)
    if slot.last_day is not None and command.last_day > slot.last_day:
        raise CommandFailure("day_outside_plan", slot.version)
    never_started = command.last_day < slot.first_day
    if _marks(session, scope, "id", slot.id, None if never_started else command.last_day):
        raise CommandFailure("plan_has_marks", slot.version)
    if never_started:
        _remove_slot(session, scope, slot.id, slot.version)
        return
    set_expected(session, slot.id, slot.version)
    session.execute(text("""
        UPDATE app.slots SET ends_on = :last WHERE household_id = :household AND id = :entity
    """), {**scope, "last": command.last_day})


def _mark(session: Session, scope: dict, command: MarkIntake) -> None:
    slot = _own_slot(session, scope, command.slot_id)
    if command.entity_id != intake_id(command.slot_id, command.local_day):
        raise CommandFailure("invalid_intake_id")
    zone = ZoneInfo(slot.zone)
    if command.local_day > today(zone):
        raise CommandFailure("future_day")
    params = {**scope, "slot": command.slot_id, "day": command.local_day}
    if session.scalar(text("""
        SELECT EXISTS (SELECT FROM app.prior_intakes
            WHERE household_id = :household AND slot_id = :slot AND local_day = :day)
    """), params):
        raise CommandFailure("already_counted")
    if command.local_day < slot.first_day or (slot.last_day is not None and command.local_day > slot.last_day):
        raise CommandFailure("day_outside_plan")
    row = session.execute(text("""
        SELECT state, version FROM app.occurrences WHERE household_id = :household AND id = :entity FOR UPDATE
    """), scope).one_or_none()
    version = row.version if row else 0
    if command.base_version != version:
        raise CommandFailure("stale_version", version)
    taking = isinstance(command, TakeIntake)
    if row is not None and row.state not in (("pending", "missed") if taking else ("pending",)):
        raise CommandFailure("invalid_transition", version)
    marked = now()
    batch = None
    if taking:
        if command.taken_at is not None:
            marked = command.taken_at
            if marked > now() + CLOCK_SKEW or marked < due_at(command.local_day, time(), zone) - timedelta(days=1):
                raise CommandFailure("invalid_taken_at", version)
        # The dose is fixed by the plan, so stock and expiry are judged here under the lock
        # instead of asking the client for a batch version that any other change would outdate.
        batch = session.execute(text("""
            SELECT id, item_id, unit, balance, expires_on, version FROM app.batches
            WHERE household_id = :household AND cabinet_id = :cabinet AND id = :batch AND deleted_at IS NULL
            FOR UPDATE
        """), {**scope, "batch": command.batch_id}).one_or_none()
        if batch is None:
            raise CommandFailure("not_found")
        if (batch.item_id, batch.unit) != (slot.item_id, slot.unit):
            raise CommandFailure("batch_mismatch", version)
        if batch.expires_on is not None and batch.expires_on < command.local_day and not command.confirm_expired:
            raise CommandFailure("expired_batch", version)
        if batch.balance < slot.dose:
            raise CommandFailure("insufficient_stock", version)
    params |= {"state": "taken" if taking else "missed", "marked": marked,
               "due": due_at(command.local_day, slot.local_time, zone)}
    if row is None:
        session.execute(text("""
            INSERT INTO app.occurrences (id, household_id, slot_id, local_day, due_at, state, marked_at)
            VALUES (:entity, :household, :slot, :day, :due, :state, :marked)
        """), params)
    else:
        set_expected(session, command.entity_id, version)
        session.execute(text("""
            UPDATE app.occurrences SET state = :state, marked_at = :marked
            WHERE household_id = :household AND id = :entity
        """), params)
    if batch is not None:
        set_expected(session, batch.id, batch.version)
        add_movement(session, scope, batch.id, "take", -slot.dose, occurrence_id=command.entity_id)


def _undo(session: Session, scope: dict, command: UndoIntake) -> None:
    row = session.execute(text(f"""
        SELECT o.state, o.version FROM app.occurrences o
        WHERE o.household_id = :household AND o.id = :entity
          AND EXISTS (SELECT FROM {_OWN_SLOTS} AND s.id = o.slot_id)
        FOR UPDATE
    """), scope).one_or_none()
    if row is None:
        raise CommandFailure("not_found")
    if command.base_version != row.version:
        raise CommandFailure("stale_version", row.version)
    if row.state not in ("taken", "missed"):
        raise CommandFailure("invalid_transition", row.version)
    take = batch = None
    if row.state == "taken":
        take = session.execute(text("""
            SELECT m.id, m.batch_id, m.delta FROM app.movements m
            WHERE m.household_id = :household AND m.occurrence_id = :entity AND m.kind = 'take'
              AND NOT EXISTS (SELECT FROM app.movements r WHERE r.reverses = m.id)
        """), scope).one()
        batch = session.execute(text("""
            SELECT balance, version, deleted_at FROM app.batches
            WHERE household_id = :household AND id = :batch FOR UPDATE
        """), {**scope, "batch": take.batch_id}).one()
        if batch.deleted_at is not None:
            raise CommandFailure("batch_archived", row.version)
        if batch.balance - take.delta >= 10**15:
            raise CommandFailure("stock_limit", row.version)
    set_expected(session, command.entity_id, row.version)
    session.execute(text("""
        UPDATE app.occurrences SET state = 'pending', marked_at = NULL
        WHERE household_id = :household AND id = :entity
    """), scope)
    if take is not None:
        set_expected(session, take.batch_id, batch.version)
        add_movement(session, scope, take.batch_id, "reversal", -take.delta, reverses=take.id)


def apply(session: Session, scope: dict, command: ScheduleCommand) -> None:
    match command:
        case CreatePlan():
            _create_plan(session, scope, command)
        case EndPlan():
            _end_plan(session, scope, _own_plan(session, scope, command.entity_id),
                      command.base_version, command.last_day)
        case SharePlan():
            plan = _own_plan(session, scope, command.entity_id)
            expect(session, plan.id, command.base_version, plan.version)
            session.execute(text("""
                UPDATE app.plans SET visibility = :visibility WHERE household_id = :household AND id = :entity
            """), {**scope, "visibility": command.visibility})
        case AddSlot():
            _create_slot(session, scope, command)
        case EndSlot():
            _end_slot(session, scope, command)
        case RemindSlot():
            slot = _own_slot(session, scope, command.entity_id)
            expect(session, slot.id, command.base_version, slot.version)
            session.execute(text("""
                UPDATE app.slots SET remind_before_min = :lead WHERE household_id = :household AND id = :entity
            """), {**scope, "lead": command.remind_before_min})
        case MarkIntake():
            _mark(session, scope, command)
        case UndoIntake():
            _undo(session, scope, command)
