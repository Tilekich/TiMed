from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import text

from test_authentication import ORIGIN
from test_inventory_api import inventory
from test_legacy_cutover import activate, enable, review
from test_legacy_import import api, approve, fixture_plan, send
from test_schedule import MIDDAY, ZONE, Schedule, day, purge
from timed.inventory import schedule


def local_plan():
    def mark(name, reminder, date, qty="0.02", **extra):
        return {"id": name, "med_id": "first", "rem_id": reminder, "date": date, "time": "08:05", "qty": qty, **extra}

    plan = fixture_plan()
    plan["reminders"] = [{"id": "morning", "med_id": "first"}, {"id": "evening", "med_id": "first"},
                         {"id": "empty", "med_id": "second"}]
    plan["intakes"] = [
        mark("today", "morning", day(), at="2026-03-10T02:05:00Z"), mark("yesterday", "morning", day(-1)),
        mark("last-month", "evening", day(-40), qty="0.03"), mark("ahead", "evening", day(1)),
    ]
    return plan


class Transfer(Schedule):
    """An imported cabinet whose managed browser has already switched to the server."""

    def __init__(self, api):
        super().__init__(api)
        self.source = local_plan()
        assert send(api, approve(api, self.source)).status_code == 200
        enable(api)
        browser = str(uuid4())
        assert activate(api, review(api, self.source, browser).json()["review"]).status_code == 200
        self.plain = api.alice
        api.alice = {**api.alice, "Origin": ORIGIN, "X-Timed-Cutover-Browser": browser}
        rows = {row["unit"]: row for row in api.cabinet_get("/batches").json()["items"]}
        self.batch, self.item = rows["legacy_ml"]["id"], rows["legacy_ml"]["item_id"]

    def body(self, **fields):
        return {
            "command_id": str(uuid4()), "plan": self.source, "zone": ZONE, "starts_on": day(),
            "groups": [{"dose": "0.02", "reminders": [{"id": "morning", "time": "08:00"},
                                                       {"id": "evening", "time": "20:00"}]}],
            "already_counted": [], "history": "all", **fields,
        }

    def post(self, body, suffix="", headers=None):
        api = self.api
        return api.client.post(f"/v1/households/{api.household}/cabinets/{api.cabinet}/legacy-schedule{suffix}",
                               headers=headers or api.alice, json=body)

    def moved(self):
        reply = self.post({"plan": self.source, "zone": ZONE}, "/status")
        assert reply.status_code == 200, reply.text
        return reply.json()["transferred"]

    def slots(self):
        return {slot["local_time"]: slot["id"] for plan in self.plans() for slot in plan["slots"]}


@pytest.fixture
def local(api, monkeypatch):
    monkeypatch.setattr(schedule, "now", lambda: MIDDAY)
    api.client.app.state.schedule_mode = "on"
    try:
        yield Transfer(api)
    finally:
        purge(api.owner)


def test_transfer_keeps_history_apart_from_stock(local, monkeypatch):
    api = local.api
    assert local.moved() == []
    body = local.body()
    receipt = local.post(body)
    assert receipt.status_code == 200, receipt.text
    assert receipt.json() == {"status": "applied", "command_id": body["command_id"], "plans": 1, "times": 2,
                              "imported_marks": 3, "declared_marks": 0, "marks_left": 1}
    api.check_ledger(local.batch, "0.123456", 1)
    plan, = local.plans()
    assert (plan["visibility"], plan["starts_on"], plan["dose"]) == ("private", day(), "0.02")
    assert local.moved() == ["morning", "evening"]

    def view(offset):
        return [(row["local_time"], row["state"], row["origin"], row["quantity"]) for row in local.intakes(day(offset))]

    assert view(0) == [("08:05", "counted_before", "imported", "0.02"), ("20:00", "unmarked", None, "0.02")]
    # Imported marks are shown for days before the server plan begins, without inventing unmarked doses.
    assert view(-1) == [("08:05", "counted_before", "imported", "0.02")]
    assert view(-40) == [("08:05", "counted_before", "imported", "0.03")]
    assert view(-2) == [] and [row[1] for row in view(1)] == ["unmarked", "unmarked"]

    slots = local.slots()
    local.refuse(local.take(slots["08:00"], day(), local.batch), 409, "already_counted")
    local.refuse(local.mark("intake.miss", slots["08:00"], day()), 409, "already_counted")
    local.ok(local.take(slots["20:00"], day(), local.batch))
    api.check_ledger(local.batch, "0.103456", 2)
    assert view(0)[1][1:3] == ("taken", "server")

    # A lost answer is repeated after midnight and in a new day still gives the same receipt.
    monkeypatch.setattr(schedule, "now", lambda: datetime(2026, 3, 11, 6, tzinfo=UTC))
    assert local.post(body).json() == receipt.json()
    assert local.post({**body, "history": "transition_day"}).json()["detail"] == "command_id_conflict"
    assert local.post(local.body()).json()["detail"] == "transition_day_changed"
    assert local.post(local.body(starts_on=day(1))).json()["detail"] == "already_transferred"
    api.check_ledger(local.batch, "0.103456", 2)


def test_minimal_history_declared_dose_and_partial_transfer(local):
    api = local.api
    first = local.body(history="transition_day", already_counted=["evening"])
    assert local.post(first).json() | {"command_id": None} == {
        "status": "applied", "command_id": None, "plans": 1, "times": 2,
        "imported_marks": 1, "declared_marks": 1, "marks_left": 3}
    assert local.intakes(day(-1)) == [] and local.intakes(day(-40)) == []
    assert [(row["local_time"], row["origin"], row["marked_at"]) for row in local.intakes()] == [
        ("08:05", "imported", "2026-03-10T02:05:00Z"), ("20:00", "declared", None)]
    local.refuse(local.take(local.slots()["20:00"], day(), local.batch), 409, "already_counted")
    # Reminders can move in parts, but each only once, even in a different group.
    rest = [{"dose": "1", "reminders": [{"id": "empty", "time": "08:00"}]}]
    assert local.post(local.body(groups=rest)).status_code == 200
    again = [{"dose": "3", "reminders": [{"id": "evening", "time": "21:00"}]}]
    assert local.post(local.body(groups=again)).json()["detail"] == "already_transferred"
    assert local.moved() == ["morning", "evening", "empty"]
    api.check_ledger(local.batch, "0.123456", 1)
    with api.owner.connect() as db:
        assert db.scalar(text("SELECT count(*) FROM app.movements")) == 1


def test_transfer_rejects_forged_changed_or_foreign_input(local):
    api = local.api
    morning = {"id": "morning", "time": "08:00"}

    def groups(*reminders, dose="0.02"):
        return [{"dose": dose, "reminders": list(reminders)}]

    for body in [
        local.body(groups=groups({"id": "unknown", "time": "08:00"})),
        local.body(groups=groups(morning, morning)),
        local.body(groups=groups(morning) * 2),
        local.body(groups=groups(morning, {"id": "empty", "time": "09:00"})),
        local.body(groups=groups(morning, {"id": "evening", "time": "08:00"})),
        local.body(groups=groups(morning, dose="0")), local.body(groups=[]),
        local.body(already_counted=["empty"]), local.body(already_counted=["morning"]),
        local.body(history="some"), local.body(visibility="family"), local.body(zone="../x"),
    ]:
        reply = local.post(body)
        assert (reply.status_code, reply.json()) == (422, {"detail": "invalid_plan"})
    forged = {**local.source, "intakes": local.source["intakes"][1:]}
    for body, reason in [
        (local.body(plan=forged), "cutover_plan_changed"), (local.body(starts_on=day(-1)), "transition_day_changed"),
        (local.body(starts_on=day(1)), "transition_day_changed"), (local.body(zone="Asia/Atlantis"), "unknown_zone"),
        (local.body(groups=[*groups(morning), *groups({"id": "evening", "time": "08:00"})]), "time_in_use"),
    ]:
        reply = local.post(body)
        assert (reply.status_code, reply.json()["detail"]) == (409, reason)
    # Neither another browser, nor another account, nor a plain client may transfer.
    other = {**api.alice, "X-Timed-Cutover-Browser": str(uuid4())}
    assert local.post(local.body(), headers=other).json()["detail"] == "legacy_cutover_required"
    assert local.post(local.body(), headers=local.plain).json()["detail"] == "unmanaged_cutover_origin"
    api.register(api.bob)
    assert local.post(local.body(), headers={**api.bob, "Origin": ORIGIN}).status_code == 404
    api.client.app.state.schedule_mode = "off"
    assert local.post(local.body()).json() == {"detail": "schedule_unavailable"}
    api.client.app.state.schedule_mode = "on"
    with api.owner.connect() as db:
        for table in ("plans", "slots", "transferred_slots", "prior_intakes"):
            assert db.scalar(text(f"SELECT count(*) FROM app.{table}")) == 0
    assert local.post(local.body()).status_code == 200


def test_every_new_command_respects_the_cutover_barrier(local):
    api = local.api
    assert local.post(local.body()).status_code == 200
    plan, slots = local.plans()[0], local.slots()
    slot = slots["20:00"]
    stale = {**api.alice, "X-Timed-Cutover-Browser": str(uuid4())}
    for body in [
        api.payload("plan.create", item_id=local.item, dose="1", starts_on=day(), zone=ZONE,
                    slots=[{"id": str(uuid4()), "local_time": "10:00"}]),
        api.payload("plan.end", plan["id"], base_version=1, last_day=day()),
        api.payload("plan.share", plan["id"], base_version=1, visibility="family"),
        api.payload("slot.add", plan_id=plan["id"], local_time="11:00", starts_on=day()),
        api.payload("slot.end", slot, base_version=1, last_day=day()),
        api.payload("slot.remind", slot, base_version=1, remind_before_min=5),
        local.take(slot, day(), local.batch), local.mark("intake.miss", slot, day()), local.undo(slot, day(), 1),
    ]:
        for headers in (stale, local.plain):
            local.refuse(body, 409, "legacy_cutover_required", headers=headers)
    assert len(local.plans()) == 1 and local.intakes()[1]["state"] == "unmarked"
    api.check_ledger(local.batch, "0.123456", 1)


def test_simultaneous_transfers_apply_once(local):
    api = local.api
    bodies = [local.body(), local.body(already_counted=["evening"])]
    barrier = Barrier(2)

    def post(body):
        barrier.wait(timeout=10)
        return local.post(body)

    with ThreadPoolExecutor(2) as pool:
        tasks = [pool.submit(post, body) for body in bodies]
        replies = [task.result(timeout=20) for task in tasks]
    assert sorted(reply.status_code for reply in replies) == [200, 409]
    assert len(local.plans()) == 1 and len(local.moved()) == 2
    api.check_ledger(local.batch, "0.123456", 1)
