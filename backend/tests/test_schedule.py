import json
import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from hashlib import sha256
from threading import Barrier
from uuid import UUID, uuid4, uuid5
from zoneinfo import ZoneInfo

import pytest
from alembic import command
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from test_inventory_api import inventory
from timed.inventory import schedule

ZONE = "Asia/Bishkek"
MIDDAY = datetime(2026, 3, 10, 6, tzinfo=UTC)  # 12:00 in Bishkek
TODAY = date(2026, 3, 10)


def day(offset=0):
    return (TODAY + timedelta(days=offset)).isoformat()


def intake_id(slot, local_day):
    return str(uuid5(UUID(slot), local_day))


def purge(owner):
    """Only this disposable database may lose schedules; a real downgrade refuses to."""
    with owner.begin() as db:
        db.execute(text("SELECT set_config('timed.purging', 'yes', true)"))
        for table in ("app.movements", "app.occurrences", "app.slots", "app.plans"):
            db.execute(text(f"DELETE FROM {table}"))


class Schedule:
    def __init__(self, api):
        self.api = api
        self.client = api.client

    def plan(self, item, *times, headers=None, **fields):
        slots = [{"id": str(uuid4()), "local_time": value} for value in times or ("08:00",)]
        body = self.api.payload("plan.create", item_id=item, slots=slots,
                                **{"dose": "1", "starts_on": day(-3), "zone": ZONE, **fields})
        result = self.api.send(body, headers=headers)
        assert result.status_code == 200, result.text
        return body["entity_id"], *(slot["id"] for slot in slots)

    def mark(self, kind, slot, local_day, base_version=0, **fields):
        return self.api.payload(kind, intake_id(slot, local_day), slot_id=slot, local_day=local_day,
                                base_version=base_version, **fields)

    def take(self, slot, local_day, batch, base_version=0, **fields):
        return self.mark("intake.take", slot, local_day, base_version, batch_id=batch, **fields)

    def undo(self, slot, local_day, base_version):
        return self.api.payload("intake.undo", intake_id(slot, local_day), base_version=base_version)

    def ok(self, body, **kwargs):
        result = self.api.send(body, **kwargs)
        assert result.status_code == 200, result.text
        return result.json()

    def refuse(self, body, status, reason, **kwargs):
        result = self.api.send(body, **kwargs)
        assert (result.status_code, result.json().get("reason")) == (status, reason), result.text
        return result.json()

    def intakes(self, first=None, last=None, **kwargs):
        result = self.api.get("/intakes", **{"from": first or day(), "to": last or first or day()}, **kwargs)
        assert result.status_code == 200, result.text
        assert result.headers["cache-control"] == "no-store"
        return result.json()["items"]

    def plans(self, **kwargs):
        result = self.api.get("/plans", **kwargs)
        assert result.status_code == 200, result.text
        return result.json()["items"]

    def events(self, slot, local_day):
        """Oldest first, as they happened."""
        return self.api.get(f"/intakes/{intake_id(slot, local_day)}/events").json()["items"][::-1]


@pytest.fixture
def plans(inventory, monkeypatch):
    monkeypatch.setattr(schedule, "now", lambda: MIDDAY)
    inventory.client.app.state.schedule_mode = "on"
    try:
        yield Schedule(inventory)
    finally:
        purge(inventory.owner)


def test_take_undo_miss_and_retake_keep_ledger_and_history(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, morning, evening = plans.plan(item, "08:00", "20:00", dose="1.5")
    assert [(row["local_time"], row["state"], row["origin"]) for row in plans.intakes()] == [
        ("08:00", "unmarked", None), ("20:00", "unmarked", None)]
    taken = plans.take(morning, day(), batch, taken_at="2026-03-10T08:07:00+06:00")
    first = plans.ok(taken)
    assert plans.ok(taken) == first
    api.check_ledger(batch, "3.5", 2)
    plans.refuse(plans.take(morning, day(), batch), 409, "stale_version")
    plans.refuse(plans.take(morning, day(), batch, 1), 409, "invalid_transition")
    plans.refuse(plans.mark("intake.miss", morning, day(), 1), 409, "invalid_transition")
    row = plans.intakes()[0]
    assert (row["state"], row["origin"], row["batch_id"], row["version"]) == ("taken", "server", batch, 1)
    assert row["marked_at"] == "2026-03-10T02:07:00Z" and row["due_at"] == "2026-03-10T02:00:00Z"

    undo = plans.undo(morning, day(), 1)
    plans.ok(undo)
    plans.ok(undo)
    api.check_ledger(batch, "5", 3)
    plans.refuse(plans.undo(morning, day(), 2), 409, "invalid_transition")
    plans.ok(plans.mark("intake.miss", morning, day(), 2))
    plans.ok(plans.take(morning, day(), batch, 3))
    api.check_ledger(batch, "3.5", 4)
    plans.ok(plans.undo(morning, day(), 4))
    plans.ok(plans.take(morning, day(), batch, 5))
    api.check_ledger(batch, "3.5", 6)
    history = plans.events(morning, day())
    assert [row["version"] for row in history] == [1, 2, 3, 4, 5, 6]
    assert [(row["previous"], row["state"]) for row in history] == [
        (None, "taken"), ("taken", "unmarked"), ("unmarked", "missed"), ("missed", "taken"),
        ("taken", "unmarked"), ("unmarked", "taken")]
    assert history[0]["marked_at"] == "2026-03-10T02:07:00Z"
    # The untouched dose stays unmarked and leaves no record.
    assert plans.intakes()[1]["state"] == "unmarked"
    assert api.get(f"/intakes/{intake_id(evening, day())}/events").status_code == 404


def test_refusals_leave_stock_and_state_untouched(plans):
    api = plans.api
    shelf, item, batch = api.start_stock("1")
    expired = api.apply("batch.add", item_id=item, batch={
        "place_id": shelf, "expiry": {"precision": "day", "value": day(-1)}, "opening_quantity": "4"})
    _, other_item, other = api.start_stock("9")
    plan, slot = plans.plan(item, dose="2", starts_on=day(-1), ends_on=day(5))
    for body, status, reason in [
        (plans.take(slot, day(), batch), 409, "insufficient_stock"),
        (plans.take(slot, day(), expired), 409, "expired_batch"),
        (plans.take(slot, day(), other), 422, "batch_mismatch"),
        (plans.take(slot, day(), str(uuid4())), 404, "not_found"),
        (plans.take(slot, day(1), expired), 422, "future_day"),
        (plans.take(slot, day(-2), expired), 422, "day_outside_plan"),
        (plans.take(slot, day(), expired, taken_at="2026-03-10T12:06:00+06:00"), 422, "invalid_taken_at"),
        (plans.take(slot, day(), expired, taken_at="2026-03-08T23:59:00+06:00"), 422, "invalid_taken_at"),
        (plans.take(str(uuid4()), day(), expired), 404, "not_found"),
        ({**plans.take(slot, day(), expired), "entity_id": str(uuid4())}, 422, "invalid_intake_id"),
        (plans.mark("intake.miss", slot, day(), 4), 409, "stale_version"),
        (plans.undo(slot, day(), 1), 404, "not_found"),
    ]:
        rejected = plans.refuse(body, status, reason)
        assert api.send(body).json() == rejected
    assert plans.intakes()[0]["state"] == "unmarked"
    # Yesterday the batch was still valid; today it needs an explicit confirmation in a new command.
    plans.ok(plans.take(slot, day(-1), expired))
    plans.ok(plans.take(slot, day(), expired, confirm_expired=True))
    api.check_ledger(expired, "0", 3)
    api.check_ledger(batch, "1", 1)
    with api.owner.begin() as db:
        db.execute(text("UPDATE app.batches SET deleted_at = now() WHERE id = :id"), {"id": expired})
    plans.refuse(plans.undo(slot, day(), 1), 409, "batch_archived")
    plans.refuse(api.payload("plan.end", plan, base_version=1, last_day=day(-1)), 409, "plan_has_marks")


def test_plan_and_time_lifecycle(plans):
    api = plans.api
    _, item, batch = api.start_stock("50")
    plan, morning = plans.plan(item)
    assert plans.plans()[0]["visibility"] == "private"
    plans.refuse(api.payload("plan.create", item_id=item, dose="1", starts_on=day(), zone=ZONE,
                             slots=[{"id": str(uuid4()), "local_time": "08:00"}]), 409, "time_in_use")
    noon = api.payload("slot.add", plan_id=plan, local_time="12:30", starts_on=day(), remind_before_min=10)
    plans.ok(noon)
    # A time added today must not turn earlier days into unmarked doses.
    assert [row["local_time"] for row in plans.intakes(day(-1))] == ["08:00"]
    plans.ok(api.payload("slot.remind", noon["entity_id"], base_version=1, remind_before_min=None))
    plans.refuse(api.payload("slot.remind", noon["entity_id"], base_version=1, remind_before_min=5), 409, "stale_version")
    plans.ok(api.payload("slot.end", morning, base_version=1, last_day=day(-1)))
    plans.refuse(plans.take(morning, day(), batch), 422, "day_outside_plan")
    # Ending a time keeps late marks possible and frees the same hour.
    plans.ok(plans.take(morning, day(-1), batch))
    again = api.payload("slot.add", plan_id=plan, local_time="08:00", starts_on=day())
    plans.ok(again)
    plans.refuse(api.payload("slot.add", plan_id=plan, local_time="08:00", starts_on=day(3)), 409, "time_in_use")

    # A new dose is a new plan; the old one ends in the same transaction.
    def replace(version):
        return api.payload("plan.create", item_id=item, dose="2", starts_on=day(-1), zone=ZONE,
                           slots=[{"id": str(uuid4()), "local_time": "08:00"}],
                           replaces={"plan_id": plan, "base_version": version})

    # Each of the four changes to its times has raised the version of the plan, a mark has not.
    seen = plans.plans()[0]["version"]
    assert seen == 5
    plans.refuse(replace(1), 409, "stale_version")
    plans.refuse(replace(seen), 409, "plan_has_marks")
    new_plan, _ = plans.plan(item, dose="2", starts_on=day(1), replaces={"plan_id": plan, "base_version": seen})
    current = {row["id"]: row for row in plans.plans()}
    assert current[plan]["ends_on"] == day() and current[new_plan]["dose"] == "2"
    assert [(row["quantity"], row["local_time"]) for row in plans.intakes(day(1))] == [("2", "08:00")]
    plans.refuse(api.payload("plan.end", plan, base_version=seen + 1, last_day=day(2)), 422, "day_outside_plan")

    # Created by mistake and never used: it disappears. A used one can only be ended.
    plans.ok(api.payload("plan.end", new_plan, base_version=1, last_day=day()))
    assert [row["id"] for row in plans.plans(status="all")] == [plan]
    plans.refuse(api.payload("plan.end", new_plan, base_version=2, last_day=day()), 404, "not_found")
    plans.ok(api.payload("plan.end", plan, base_version=seen + 1, last_day=day(-1)))
    assert plans.plans() == [] and len(plans.plans(status="all")) == 1
    api.check_ledger(batch, "49", 2)


def test_undone_mark_prevents_deleting_the_plan(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    plan, slot = plans.plan(item, starts_on=day())
    plans.ok(plans.take(slot, day(), batch))
    plans.ok(plans.undo(slot, day(), 1))
    plans.refuse(api.payload("plan.end", plan, base_version=1, last_day=day(-1)), 409, "plan_has_marks")
    plans.refuse(api.payload("slot.end", slot, base_version=1, last_day=day(-1)), 409, "plan_has_marks")
    plans.ok(api.payload("plan.end", plan, base_version=1, last_day=day()))
    assert len(plans.events(slot, day())) == 2


def test_limits_and_invalid_plans(plans):
    api = plans.api
    _, item, _ = api.start_stock("5")
    times = [f"{hour:02}:{minute:02}" for hour in range(5) for minute in range(0, 60, 6)]
    plans.plan(item, *times)
    extra = [{"id": str(uuid4()), "local_time": "23:00"}]
    base = {"item_id": item, "dose": "1", "starts_on": day(), "zone": ZONE, "slots": extra}
    plans.refuse(api.payload("plan.create", **base), 409, "schedule_limit")
    plans.refuse(api.payload("plan.create", **{**base, "zone": "Asia/Atlantis"}), 422, "unknown_zone")
    plans.refuse(api.payload("plan.create", **{**base, "starts_on": day(400)}), 422, "day_outside_plan")
    plans.refuse(api.payload("plan.create", **{**base, "item_id": str(uuid4())}), 404, "not_found")
    for change in [{"dose": "0"}, {"dose": "-1"}, {"dose": 1}, {"zone": "../etc/passwd"}, {"zone": ""},
                   {"starts_on": "2026-02-29"}, {"ends_on": day(-1)}, {"slots": []}, {"slots": extra * 2},
                   {"slots": [{"id": str(uuid4()), "local_time": "24:00"}]}, {"for_account": str(uuid4())}]:
        assert api.send(api.payload("plan.create", **{**base, **change})).status_code == 422, change
    assert api.send(plans.take(str(uuid4()), day(), str(uuid4()), taken_at="0001-01-01T00:00:00+14:00")).status_code == 422
    for params in [{"from": day(), "to": day(-1)}, {"from": day(), "to": day(31)},
                   {"from": "9999-12-30", "to": "9999-12-31"}, {"from": day()}]:
        assert api.get("/intakes", **params).status_code == 422
    assert len(plans.plans()) == 1


def test_replay_after_midnight_and_changed_body(plans, monkeypatch):
    api = plans.api
    _, item, batch = api.start_stock("5")
    monkeypatch.setattr(schedule, "now", lambda: datetime(2026, 3, 10, 17, 59, tzinfo=UTC))  # 23:59
    _, slot = plans.plan(item)
    taken = plans.take(slot, day(), batch)
    refused = plans.take(slot, day(1), batch)
    original = plans.ok(taken)
    rejection = plans.refuse(refused, 422, "future_day")
    monkeypatch.setattr(schedule, "now", lambda: datetime(2026, 3, 12, 6, tzinfo=UTC))
    # The stored outcome wins, although the same request would now be judged differently.
    assert plans.ok(taken) == original
    assert api.send(refused).json() == rejection
    for changed in [{**taken, "local_day": day(1), "entity_id": intake_id(slot, day(1))},
                    {**taken, "confirm_expired": True}, {**taken, "base_version": 1},
                    {**taken, "taken_at": "2026-03-10T08:00:00Z"},
                    {**plans.mark("intake.miss", slot, day()), "command_id": taken["command_id"]}]:
        plans.refuse(changed, 409, "command_id_conflict")
    api.check_ledger(batch, "4", 2)
    # A late mark for a past day is still possible.
    plans.ok(plans.take(slot, day(1), batch))
    api.check_ledger(batch, "3", 3)


def test_two_clients_marking_the_same_dose(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item)
    for round_ in range(3):
        version = 2 * round_
        barrier = Barrier(2)

        def send(body):
            barrier.wait(timeout=10)
            return api.send(body)

        with ThreadPoolExecutor(2) as pool:
            tasks = [pool.submit(send, plans.take(slot, day(), batch, version)) for _ in range(2)]
            codes = sorted(task.result(timeout=20).status_code for task in tasks)
        assert codes == [200, 409]
        api.check_ledger(batch, "4", 2 + 2 * round_)
        plans.ok(plans.undo(slot, day(), version + 1))
        api.check_ledger(batch, "5", 3 + 2 * round_)


def test_resolve_only_then_late_original_and_disabled_setting(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item, "08:00", "20:00")[:2]
    url = f"/v1/households/{api.household}/commands?resolve_only=true"
    lost, done = plans.take(slot, day(), batch), plans.mark("intake.miss", slot, day(-1))
    plans.ok(done)
    api.client.app.state.schedule_mode = "off"
    # Existing work is unaffected and an uncertain command can still be settled, but nothing new runs.
    plans.refuse(plans.take(slot, day(-2), batch), 409, "schedule_unavailable")
    plans.refuse(done, 409, "schedule_unavailable")
    assert api.client.post(url, headers=api.alice, json=done).json()["status"] == "applied"
    assert api.client.post(url, headers=api.alice, json=lost).json()["reason"] == "command_not_applied"
    for path in ("/plans", f"/intakes?from={day()}&to={day()}", f"/intakes/{done['entity_id']}/events"):
        reply = api.client.get(f"/v1/households/{api.household}{path}", headers=api.alice)
        assert reply.status_code == 404 and reply.json() == {"detail": "schedule_unavailable"}
    api.apply("stock.credit", batch, base_version=2, quantity="1")
    with api.owner.connect() as db:
        assert db.scalar(text("SELECT count(*) FROM app.plans")) == 1
    api.client.app.state.schedule_mode = "on"
    plans.refuse(lost, 409, "command_not_applied")
    assert plans.intakes(day(-1))[0]["state"] == "missed"
    api.check_ledger(batch, "6", 2)


def test_privacy_sharing_and_replay_after_role_change(plans, caplog):
    api = plans.api
    bob = api.share_cabinet("editor")
    _, item, batch = api.start_stock("5")
    plan, slot = plans.plan(item)
    taken = plans.take(slot, day(), batch)
    plans.ok(taken)
    occurrence = taken["entity_id"]

    def feed():
        with api.client.app.state.database.transaction(actor_id=UUID(bob)) as session:
            return set(session.scalars(text("SELECT entity FROM sync.changes")))

    # A private plan is invisible in lists, history, the change feed and refusals.
    assert plans.plans(headers=api.bob) == [] and plans.intakes(headers=api.bob) == []
    assert api.get(f"/intakes/{occurrence}/events", headers=api.bob).status_code == 404
    assert feed() == {"cabinets", "places", "items", "batches", "movements"}
    for body in (plans.take(slot, day(-1), batch), plans.undo(slot, day(), 1),
                 api.payload("plan.end", plan, base_version=1, last_day=day()),
                 api.payload("plan.share", plan, base_version=1, visibility="family")):
        plans.refuse(body, 404, "not_found", headers=api.bob)
    bob_plan, _ = plans.plan(item, headers=api.bob)  # Same medicine and hour: no hint about the other plan.
    movements = api.cabinet_get(f"/batches/{batch}/movements", headers=api.bob).json()["items"]
    assert [row["kind"] for row in movements] == ["opening"]
    # Known and disclosed limit: the shared balance itself still reveals consumption.
    assert api.cabinet_get(f"/batches/{batch}", headers=api.bob).json()["balance"] == "4"

    plans.ok(api.payload("plan.share", plan, base_version=1, visibility="family"))
    shared = next(row for row in plans.plans(headers=api.bob) if row["id"] == plan)
    assert (shared["own"], shared["editable"]) == (False, False)
    seen = next(row for row in plans.intakes(headers=api.bob) if row["plan_id"] == plan)
    assert (seen["state"], seen["batch_id"], seen["editable"]) == ("taken", None, False)
    assert api.get(f"/intakes/{occurrence}/events", headers=api.bob).status_code == 200
    plans.refuse(plans.take(slot, day(-1), batch), 404, "not_found", headers=api.bob)
    plans.refuse(taken, 409, "command_id_conflict", headers=api.bob)
    assert bob_plan not in {row["id"] for row in plans.plans()}
    plans.ok(api.payload("plan.share", plan, base_version=2, visibility="private"))
    assert plan not in {row["id"] for row in plans.plans(headers=api.bob)}

    # Rights are judged before a stored outcome is returned.
    def member(**values):
        with api.owner.begin() as db:
            db.execute(text("UPDATE app.members SET role = :role, revoked_at = :revoked "
                            "WHERE household_id = :household AND account_id = :account"),
                       {"household": api.household, "account": api.profile["id"], "revoked": None, **values})

    member(role="reader")
    assert api.send(taken).status_code == 403
    assert plans.plans()[0]["editable"] is False
    member(role="owner", revoked=datetime.now(UTC))
    assert api.send(taken).status_code == 404 and api.get("/plans").status_code == 404
    member(role="owner")
    assert api.send(taken).status_code == 200
    api.check_ledger(batch, "4", 2)
    assert not any(value in caplog.text for value in ("Synthetic stock", slot, batch))


def test_zone_transitions_and_leap_day(plans, monkeypatch):
    berlin = ZoneInfo("Europe/Berlin")
    at = datetime.strptime("02:30", "%H:%M").time()
    assert schedule.due_at(date(2026, 3, 29), at, berlin).isoformat() == "2026-03-29T01:30:00+00:00"  # skipped hour
    assert schedule.due_at(date(2026, 10, 25), at, berlin).isoformat() == "2026-10-25T00:30:00+00:00"  # first of two
    api = plans.api
    _, item, batch = api.start_stock("9")
    # 11:30 UTC on 28 February 2028: already the 29th in Kiritimati, still the 28th in Honolulu.
    monkeypatch.setattr(schedule, "now", lambda: datetime(2028, 2, 28, 11, 30, tzinfo=UTC))
    _, east = plans.plan(item, zone="Pacific/Kiritimati", starts_on="2028-02-28")
    _, west = plans.plan(item, "09:00", zone="Pacific/Honolulu", starts_on="2028-02-27")
    plans.ok(plans.take(east, "2028-02-29", batch))
    plans.refuse(plans.take(west, "2028-02-29", batch), 422, "future_day")
    assert {row["zone"]: row["today"] for row in plans.plans()} == {
        "Pacific/Kiritimati": "2028-02-29", "Pacific/Honolulu": "2028-02-28"}
    api.check_ledger(batch, "8", 2)


def test_existing_command_hashes_are_unchanged(plans):
    api = plans.api
    place, _, batch = api.start_stock("5")
    body = api.payload("stock.credit", batch, base_version=2, quantity="1.50")
    api.send(body)
    expected = {"household_id": api.household, "entity_id": batch, "protocol_version": 1,
                "cabinet_id": api.cabinet, "kind": "stock.credit", "base_version": 2, "quantity": "1.5"}
    digest = sha256(json.dumps(expected, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    with api.owner.connect() as db:
        assert db.scalar(text("SELECT request_hash FROM sync.commands WHERE id = :id"),
                         {"id": body["command_id"]}) == digest
