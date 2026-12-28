"""Stage 6.1.1, corrections after its review: names, times seen by the client, and the moments of decreases."""

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from threading import Barrier
from uuid import uuid4

import pytest
from sqlalchemy import text

from test_inventory_api import inventory
from test_legacy_import import api
from test_legacy_schedule import local
from test_schedule import MIDDAY, ZONE, day, plans
from test_schedule_stabilization import answers, hand


def named_stock(stock, place, name, quantity="20"):
    batch = str(uuid4())
    item = stock.apply("item.create", display_name=name, unit="pack", batch_id=batch,
                       batch={"place_id": place, "opening_quantity": quantity})
    return item, batch


# The same medicine entered twice

@pytest.mark.parametrize("name, namesake", [
    ("Парацетамол", "ПАРАЦЕТАМОЛ"),
    ("Ёлочный  сироп", " ёлочный сироп"),
    ("Өмүр Ңүү", "өмүр ңүү"),
])
def test_names_in_another_case_bring_the_question_whatever_the_database_locale(hand, name, namesake):
    plans, stock = hand.plans, hand.api
    place = stock.apply("place.create", name="Synthetic shelf")
    item, batch = named_stock(stock, place, name)
    _, twin = named_stock(stock, place, namesake)
    _, slot = plans.plan(item)
    seen = hand.debit(twin)
    assert [(row["id"], row["countable"]) for row in hand.listed(slot).json()["items"]] == [(seen, False)]
    # Without an answer nothing is debited: this may be the very same dose.
    plans.refuse(plans.take(slot, day(), batch), 409, "manual_debits_changed")
    assert (hand.balance(batch), hand.balance(twin)) == (20, 19)
    plans.ok(plans.take(slot, day(), batch, **answers(separate=[seen])))
    assert (hand.balance(batch), hand.balance(twin)) == (19, 19)


# A page that has not seen the latest times of a plan

def times_on(plans, offset):
    return [row["local_time"] for row in plans.intakes(day(offset))]


def new_dose(plans, item, seen, times, **fields):
    """What an open page sends: the version and the times that it has read."""
    return plans.api.payload("plan.create", item_id=item, dose="2", starts_on=day(), zone=ZONE,
                             slots=[{"id": str(uuid4()), "local_time": value} for value in times],
                             replaces={"plan_id": seen["id"], "base_version": seen["version"]}, **fields)


@pytest.mark.parametrize("change", ["added", "removed", "removed today", "reminder"])
def test_new_dose_from_an_outdated_page_neither_loses_nor_restores_a_time(plans, change):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    plan, morning, evening = plans.plan(item, "08:00", "20:00", **({"starts_on": day()} if change == "removed" else {}))
    seen, = plans.plans()
    if change == "added":
        plans.ok(stock.payload("slot.add", plan_id=plan, local_time="14:00", starts_on=day(1)))
    elif change == "reminder":
        plans.ok(stock.payload("slot.remind", evening, base_version=1, remind_before_min=15))
    else:
        # A time without any mark disappears; one of an older plan ends yesterday.
        plans.ok(stock.payload("slot.end", evening, base_version=1, last_day=day(-1)))
    expected = {"added": ["08:00", "14:00", "20:00"], "reminder": ["08:00", "20:00"]}.get(change, ["08:00"])
    assert times_on(plans, 1) == expected
    refusal = plans.refuse(new_dose(plans, item, seen, ["08:00", "20:00"]), 409, "stale_version")
    current, = plans.plans()
    assert refusal["server_version"] == current["version"] > seen["version"]
    assert times_on(plans, 1) == expected and current["dose"] == "1"
    # The page that has read the current times succeeds, and repeating its command changes nothing.
    body = new_dose(plans, item, current, expected)
    # It has read the days of every time as well, and sends them on.
    added = {row["local_time"]: row["added_on"] for row in current["slots"]}
    body["slots"] = [{**row, **({"starts_on": added[row["local_time"]]} if added[row["local_time"]] else {})} for row in body["slots"]]
    first = plans.ok(body)
    assert plans.ok(body) == first
    assert times_on(plans, 1) == expected and {row["quantity"] for row in plans.intakes(day(1))} == {"2"}


def test_ending_a_plan_from_an_outdated_page_is_refused_after_its_times_changed(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plan, _ = plans.plan(item)
    seen, = plans.plans()
    plans.ok(stock.payload("slot.add", plan_id=plan, local_time="14:00", starts_on=day(1)))
    plans.refuse(stock.payload("plan.end", plan, base_version=seen["version"], last_day=day(-1)), 409, "stale_version")
    assert times_on(plans, 1) == ["08:00", "14:00"]


def test_marking_a_dose_leaves_the_version_of_the_plan_alone(plans):
    """Otherwise every mark on the phone would close the plan form on the computer."""
    _, item, batch = plans.api.start_stock("10")
    _, slot = plans.plan(item)
    before, = plans.plans()
    plans.ok(plans.take(slot, day(-1), batch))
    after, = plans.plans()
    assert after["version"] == before["version"]


def test_parallel_new_dose_and_new_time_never_lose_a_time(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    for hour in range(4):
        start = f"0{hour}:00"
        plan, _ = plans.plan(item, start)
        seen = next(row for row in plans.plans() if row["id"] == plan)
        bodies = [new_dose(plans, item, seen, [start]),
                  stock.payload("slot.add", plan_id=plan, local_time=f"1{hour}:30", starts_on=day(1))]
        gate = Barrier(2)

        def run(body):
            gate.wait()
            return stock.send(body).json()

        with ThreadPoolExecutor(2) as pool:
            changed, added = pool.map(run, bodies)
        # Whoever comes second learns about the other: nothing that was confirmed disappears.
        assert [changed["status"], added["status"]].count("applied") == 1, (changed, added)
        if added["status"] == "applied":
            assert changed["reason"] == "stale_version" and f"1{hour}:30" in times_on(plans, 1)
        else:
            assert added["reason"] in ("day_outside_plan", "not_found")


def test_a_time_may_pause_and_come_back_but_is_never_due_twice(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")

    def body(*dates):
        return stock.payload("plan.create", item_id=item, dose="1", starts_on=day(), zone=ZONE, slots=[
            {"id": str(uuid4()), "local_time": "12:00", **row} for row in dates])

    for overlap in ([{}, {}], [{"ends_on": day(2)}, {"starts_on": day(2)}], [{"starts_on": day(5)}, {"ends_on": day(5)}]):
        assert stock.send(body(*overlap)).status_code == 422
    plans.ok(body({"starts_on": day(5)}, {"ends_on": day(2)}))
    assert [offset for offset in range(8) if times_on(plans, offset)] == [0, 1, 2, 5, 6, 7]
    # Changing the dose keeps the pause.
    seen, = plans.plans()
    plans.ok(stock.payload("plan.create", item_id=item, dose="2", starts_on=day(), zone=ZONE,
                           replaces={"plan_id": seen["id"], "base_version": seen["version"]},
                           slots=[{"id": str(uuid4()), "local_time": "12:00", "ends_on": day(2)},
                                  {"id": str(uuid4()), "local_time": "12:00", "starts_on": day(5)}]))
    assert [offset for offset in range(8) if times_on(plans, offset)] == [0, 1, 2, 5, 6, 7]


def test_the_earliest_new_time_decides_whether_today_needs_a_confirmation(plans):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    plan, morning = plans.plan(item)
    plans.ok(plans.take(morning, day(-1), batch))
    _, other = plans.plan(item, "10:00")
    plans.ok(plans.take(other, day(), batch))
    seen = next(row for row in plans.plans() if row["id"] == plan)
    body = stock.payload("plan.create", item_id=item, dose="2", starts_on=day(), zone=ZONE,
                         replaces={"plan_id": plan, "base_version": seen["version"]},
                         slots=[{"id": str(uuid4()), "local_time": "08:00"}, {"id": str(uuid4()), "local_time": "13:00"},
                                {"id": str(uuid4()), "local_time": "18:00", "starts_on": day(4)}])
    plans.refuse(body, 409, "dose_marked_today")


# The moments of decreases made by hand

def open_adjustments(hand, batch):
    """How much is decreased by hand at each moment, however many entries describe it."""
    with hand.api.owner.connect() as db:
        return [(row.occurred_at, str(row.quantity)) for row in db.execute(text("""
            SELECT m.occurred_at, trim_scale(sum(-m.delta)) AS quantity FROM app.movements m
            WHERE m.batch_id = :batch AND m.kind = 'adjust'
              AND NOT EXISTS (SELECT FROM app.movements r WHERE r.reverses = m.id)
            GROUP BY m.occurred_at ORDER BY m.occurred_at
        """), {"batch": batch})]


def test_withdrawing_yesterdays_dose_says_nothing_about_today(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot = plans.plan(item)
    yesterday = MIDDAY - timedelta(days=1)
    seen = hand.debit(batch, at=yesterday)
    plans.ok(plans.take(slot, day(-1), batch, **answers(same=[seen])))
    plans.ok(plans.undo(slot, day(-1), 1))
    assert open_adjustments(hand, batch) == [(yesterday, "1")]
    assert hand.listed(slot).json()["items"] == [], "nothing was decreased today"
    plans.ok(plans.take(slot, day(), batch))
    assert hand.balance(batch) == 8
    # Yesterday's dose still asks about the decrease of yesterday, and counts it once.
    again, = hand.listed(slot, day(-1)).json()["items"]
    plans.ok(plans.take(slot, day(-1), batch, 2, **answers(same=[again["id"]])))
    assert hand.balance(batch) == 8


def test_every_part_of_a_dose_returns_to_the_moment_of_its_decrease(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot = plans.plan(item, dose="2")
    moments = [MIDDAY + timedelta(minutes=minute) for minute in range(4)]
    # Sent out of order: the times decide, not the order of the answers.
    seen = [hand.debit(batch, quantity, at=at) for quantity, at in zip(["0.5", "1", "1.5", "0.25"], moments)][::-1]
    before = open_adjustments(hand, batch)
    for version in (0, 2, 4):
        plans.ok(plans.take(slot, day(), batch, version, **answers(same=seen, partial=True)))
        assert open_adjustments(hand, batch) == [(moments[2], "1"), (moments[3], "0.25")]
        assert hand.balance(batch) == Decimal("6.75")
        plans.ok(plans.undo(slot, day(), version + 1))
        assert hand.balance(batch) == Decimal("6.75")
        assert open_adjustments(hand, batch) == before
        seen = [row["id"] for row in hand.listed(slot).json()["items"]]


def test_window_covers_the_whole_day_of_the_dose_and_no_other(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("20")
    _, morning, evening = plans.plan(item, "08:00", "20:00")
    midnight = datetime(2026, 3, 9, 18, tzinfo=UTC)
    before, after = hand.debit(batch, at=midnight - timedelta(minutes=1)), hand.debit(batch, at=midnight + timedelta(minutes=1))
    noon_before = hand.debit(batch, at=MIDDAY - timedelta(days=1))

    def asked(slot, offset):
        return {row["id"] for row in hand.listed(slot, day(offset)).json()["items"]}

    assert asked(evening, 0) == {after}, "since midnight, not only since six hours before the dose"
    assert asked(morning, 0) == {after}
    assert asked(morning, -1) == asked(evening, -1) == {before, after, noon_before}, "counted from the day of the dose"


def test_a_counted_decrease_disappears_from_every_list(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot, _ = plans.plan(item, "08:00", "20:00")
    seen = hand.debit(batch)
    assert plans.plans()[0]["debited_today"] == "1"
    plans.ok(plans.take(slot, day(), batch, **answers(same=[seen])))
    assert plans.plans()[0]["debited_today"] == "0"


def test_a_counted_decrease_disappears_from_the_transfer_form(local):
    def debits():
        return [row["id"] for row in local.post({"plan": local.source, "zone": ZONE}, "/status").json()["debits"]]

    local.ok(local.api.payload("stock.debit", local.batch, base_version=local.api.batch(local.batch)["version"], quantity="0.02"))
    seen, = debits()
    _, slot = local.plan(local.item, "09:00", dose="0.02", starts_on=day())
    local.ok(local.take(slot, day(), local.batch, **answers(same=[seen])))
    assert debits() == []


def test_a_decrease_of_another_author_is_never_counted(hand):
    """A second barrier: a personal cabinet has one member, but the rule does not rely on it."""
    plans, stock = hand.plans, hand.api
    other = stock.register(stock.bob)["id"]
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item)
    seen = hand.debit(batch)
    with stock.owner.begin() as db:
        db.execute(text("INSERT INTO app.members(household_id, account_id, role) VALUES (:household, :other, 'editor')"),
                   {"household": stock.household, "other": other})
        db.execute(text("ALTER TABLE sync.commands DISABLE TRIGGER USER"))
        db.execute(text("""UPDATE sync.commands SET actor_id = :other
            WHERE id = (SELECT command_id FROM app.movements WHERE id = :seen)"""), {"other": other, "seen": seen})
        db.execute(text("ALTER TABLE sync.commands ENABLE TRIGGER USER"))
    assert [row["countable"] for row in hand.listed(slot).json()["items"]] == [False]
    plans.refuse(plans.take(slot, day(), batch, **answers(same=[seen])), 409, "debit_not_countable")


# The database contract

@pytest.mark.parametrize("change, restore", [
    ("REVOKE USAGE ON SCHEMA sync FROM timed_runtime", "GRANT USAGE ON SCHEMA sync TO timed_runtime"),
    ("REVOKE USAGE ON SCHEMA catalog FROM timed_runtime", "GRANT USAGE ON SCHEMA catalog TO timed_runtime"),
    ("REVOKE SELECT ON catalog.units FROM timed_runtime", "GRANT SELECT ON catalog.units TO timed_runtime"),
    ("GRANT UPDATE(code) ON catalog.units TO timed_runtime", "REVOKE UPDATE(code) ON catalog.units FROM timed_runtime"),
    ("GRANT SELECT ON catalog.claims TO timed_runtime", "REVOKE SELECT ON catalog.claims FROM timed_runtime"),
])
def test_rights_outside_the_tables_of_the_account_are_part_of_the_contract(inventory, change, restore):
    ready = "/v1/health/ready"
    assert inventory.client.get(ready).json() == {"status": "ok"}
    with inventory.owner.begin() as db:
        db.execute(text(change))
    try:
        assert inventory.client.get(ready).json() == {"status": "schema_incompatible"}
    finally:
        with inventory.owner.begin() as db:
            db.execute(text(restore))
    assert inventory.client.get(ready).json() == {"status": "ok"}
