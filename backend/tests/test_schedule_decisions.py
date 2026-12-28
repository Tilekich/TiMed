"""Stage 6.1.1, second review: a command counts only together with what its author was shown."""

import json
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from hashlib import sha256
from threading import Barrier
from time import sleep
from uuid import UUID, uuid4

import pytest
from pydantic import TypeAdapter
from sqlalchemy import text

from test_inventory_api import inventory
from test_legacy_import import api
from test_legacy_schedule import local
from test_schedule import MIDDAY, ZONE, day, plans
from test_schedule_corrections import named_stock, new_dose, times_on
from test_schedule_stabilization import answers, hand
from timed.inventory import schedule
from timed.inventory.models import InventoryCommand
from timed.legacy_schedule import Transfer as TransferBody
from timed.schema_contract import digest

READY = "/v1/health/ready"
LATE = datetime(2026, 3, 10, 20, tzinfo=UTC)  # 21:00 in Berlin, already the next day in Bishkek.


def times(*values, **dates):
    return [{"id": str(uuid4()), "local_time": value, **dates} for value in values]


# The same medicine entered twice, in spellings that look alike

@pytest.mark.parametrize("name, namesake", [
    ("Ёлка", unicodedata.normalize("NFD", "ЁЛКА")),
    (unicodedata.normalize("NFD", "Май"), "МАЙ"),
    ("Café", unicodedata.normalize("NFD", "café")),
    ("ΣΟΣ", "σος"),
    ("Витамин B12", "витамин B₁₂"),
    ("Test ß", "TEST ẞ"),
    ("Masse", "MAẞE"),
])
def test_names_that_look_the_same_bring_the_question(hand, name, namesake):
    plans, stock = hand.plans, hand.api
    place = stock.apply("place.create", name="Synthetic shelf")
    item, batch = named_stock(stock, place, name)
    _, twin = named_stock(stock, place, namesake)
    _, slot = plans.plan(item)
    seen = hand.debit(twin)
    plans.refuse(plans.take(slot, day(), batch), 409, "manual_debits_changed")
    assert (hand.balance(batch), hand.balance(twin)) == (20, 19)
    # Only a question: the two are never treated as one medicine.
    assert [(row["id"], row["countable"]) for row in hand.listed(slot).json()["items"]] == [(seen, False)]
    plans.refuse(plans.take(slot, day(), batch, **answers(same=[seen])), 409, "debit_not_countable")
    plans.ok(plans.take(slot, day(), batch, **answers(separate=[seen])))
    assert (hand.balance(batch), hand.balance(twin)) == (19, 19)


def test_different_names_bring_no_question(hand):
    plans, stock = hand.plans, hand.api
    place = stock.apply("place.create", name="Synthetic shelf")
    item, batch = named_stock(stock, place, "Мел")
    for other in ("Мёл", "Мел 2", "М ел"):
        hand.debit(named_stock(stock, place, other)[1])
    _, slot = plans.plan(item)
    assert hand.listed(slot).json()["items"] == []
    plans.ok(plans.take(slot, day(), batch))


def test_a_new_namesake_after_the_preview_still_requires_an_answer(hand):
    plans, stock = hand.plans, hand.api
    place = stock.apply("place.create", name="Synthetic shelf")
    item, batch = named_stock(stock, place, "Test ß")
    _, slot = plans.plan(item)
    assert hand.listed(slot).json()["items"] == []
    body = plans.take(slot, day(), batch, manual_debits=[])

    _, twin = named_stock(stock, place, "TEST ẞ")
    seen = hand.debit(twin)
    plans.refuse(body, 409, "manual_debits_changed")
    assert [(row["id"], row["countable"]) for row in hand.listed(slot).json()["items"]] == [(seen, False)]
    stock.check_ledger(batch, "20", 1)
    stock.check_ledger(twin, "19", 2)


# Missing data is never "nothing was found"

HIDDEN_UNITS = ("ALTER TABLE catalog.units ENABLE ROW LEVEL SECURITY", "ALTER TABLE catalog.units DISABLE ROW LEVEL SECURITY")


@pytest.mark.parametrize("change, restore", [
    HIDDEN_UNITS,
    ("ALTER TABLE catalog.units RENAME dimension TO kind", "ALTER TABLE catalog.units RENAME kind TO dimension"),
    ("CREATE POLICY few ON catalog.units USING (code <> 'pack')", "DROP POLICY few ON catalog.units"),
    ("ALTER TABLE catalog.units ALTER display_name DROP NOT NULL", "ALTER TABLE catalog.units ALTER display_name SET NOT NULL"),
])
def test_the_catalog_objects_in_use_are_part_of_the_contract(inventory, change, restore):
    assert inventory.client.get(READY).json() == {"status": "ok"}
    with inventory.owner.begin() as db:
        db.execute(text(change))
    try:
        reply = inventory.client.get(READY)
        assert (reply.status_code, reply.json()) == (503, {"status": "schema_incompatible"})
    finally:
        with inventory.owner.begin() as db:
            db.execute(text(restore))
    assert inventory.client.get(READY).json() == {"status": "ok"}


def test_a_view_is_described_by_what_it_shows(inventory):
    """There is none today; one accepted later must not change its meaning unnoticed."""
    view = "CREATE OR REPLACE VIEW catalog.shown AS SELECT code FROM catalog.units"
    seen = []
    with inventory.owner.connect() as db:
        for change in (view, f"{view} WHERE code <> 'pack'"):
            db.execute(text(change))
            db.execute(text("GRANT SELECT ON catalog.shown TO timed_runtime"))
            seen.append(digest(db))
        db.rollback()
    assert len(set(seen)) == 2


@pytest.mark.parametrize("cold", [True, False])
def test_a_dose_is_never_debited_while_the_units_are_unreadable(hand, cold):
    """Neither a new check of the contract nor one that has just been confirmed may lose the question."""
    plans, stock = hand.plans, hand.api
    place, item, batch = stock.start_stock("10")
    _, twin = named_stock(stock, place, "synthetic STOCK", "10")
    _, slot = plans.plan(item)
    seen = [hand.debit(batch), hand.debit(twin)]
    before = hand.ledger(batch)
    contract = stock.client.app.state.schema_contract
    body = plans.take(slot, day(), batch)
    with stock.owner.begin() as db:
        db.execute(text(HIDDEN_UNITS[0]))
    try:
        if cold:
            contract.confirmed_at = None
        reply = stock.send(body)
        assert reply.status_code == (503 if cold else 409), reply.text
        if not cold:
            assert reply.json()["reason"] == "manual_debits_changed"
            assert {row["id"] for row in hand.listed(slot).json()["items"]} == set(seen)
    finally:
        with stock.owner.begin() as db:
            db.execute(text(HIDDEN_UNITS[1]))
        contract.confirmed_at = None
    assert hand.ledger(batch) == before and hand.balance(batch) == 9
    assert plans.intakes()[0]["state"] == "unmarked"


# "The same doses go on" is checked, not believed

def test_the_same_clock_time_in_another_zone_is_a_new_dose(plans, monkeypatch):
    stock = plans.api
    monkeypatch.setattr(schedule, "now", lambda: LATE)
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item, "20:00", zone="Europe/Berlin")
    plans.ok(plans.take(slot, day(), batch))
    seen, = plans.plans()

    def moved(zone, **fields):
        return stock.payload("plan.create", item_id=item, dose="2", starts_on=day(1), zone=zone, slots=times("20:00"),
                             replaces={"plan_id": seen["id"], "base_version": seen["version"]}, **fields)

    plans.refuse(moved(ZONE), 409, "dose_marked_today")
    current, = plans.plans()
    assert (current["version"], current["ends_on"]) == (seen["version"], None)
    assert Decimal(stock.batch(batch)["balance"]) == 9
    # In its own zone the time goes on tomorrow; another one is possible once the user has said so.
    plans.ok(moved(ZONE, additional_dose=True))
    assert Decimal(stock.batch(batch)["balance"]) == 9


def test_a_plan_that_has_not_begun_does_not_vouch_for_a_dose_today(plans):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item, "12:00")
    plans.ok(plans.take(slot, day(), batch))
    plans.plan(item, "20:00", starts_on=day(1))
    seen = next(row for row in plans.plans() if row["starts_on"] == day(1))
    plans.refuse(new_dose(plans, item, seen, ["20:00"]), 409, "dose_marked_today")
    assert times_on(plans, 0) == ["12:00"]


def test_backdated_replacement_cannot_bring_back_an_extra_dose_without_consent(plans):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    old, noon = plans.plan(item, "12:00")
    plans.ok(stock.payload("slot.end", noon, base_version=1, last_day=day(-1)))
    _, morning = plans.plan(item, "08:00")
    plans.ok(plans.take(morning, day(), batch))
    seen = next(row for row in plans.plans(status="all") if row["id"] == old)
    before = plans.plans(status="all")
    slots = times("12:00", starts_on=day(-1))

    def replace(**fields):
        return stock.payload("plan.create", item_id=item, dose="2", starts_on=day(-1), zone=ZONE, slots=slots,
                             replaces={"plan_id": old, "base_version": seen["version"]}, **fields)

    unconfirmed = replace()
    plans.refuse(unconfirmed, 409, "dose_marked_today")
    assert plans.plans(status="all") == before
    assert times_on(plans, 0) == ["08:00"]
    stock.check_ledger(batch, "9", 2)
    confirmed = replace(additional_dose=True)
    assert plans.ok(confirmed) == plans.ok(confirmed)
    assert times_on(plans, 0) == ["08:00", "12:00"]
    stock.check_ledger(batch, "9", 2)
    plans.ok(plans.take(slots[0]["id"], day(), batch))
    stock.check_ledger(batch, "7", 3)


def test_backdated_replacement_can_keep_a_time_that_resumed_today(plans):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    old, noon = plans.plan(item, "12:00")
    plans.ok(stock.payload("slot.end", noon, base_version=1, last_day=day(-2)))
    plans.ok(stock.payload("slot.add", plan_id=old, local_time="12:00", starts_on=day()))
    _, morning = plans.plan(item, "08:00")
    plans.ok(plans.take(morning, day(), batch))
    seen = next(row for row in plans.plans() if row["id"] == old)
    assert times_on(plans, -1) == ["08:00"] and times_on(plans, 0) == ["08:00", "12:00"]
    body = stock.payload("plan.create", item_id=item, dose="2", starts_on=day(-1), zone=ZONE,
                         slots=times("12:00", starts_on=day()),
                         replaces={"plan_id": old, "base_version": seen["version"]})
    plans.ok(body)
    assert times_on(plans, -1) == ["08:00"]
    assert [(row["local_time"], row["quantity"]) for row in plans.intakes()] == [("08:00", "1"), ("12:00", "2")]
    stock.check_ledger(batch, "9", 2)


@pytest.mark.parametrize("first,last", [(-1, -1), (1, None)])
def test_only_a_replacement_time_due_today_needs_consent(plans, first, last):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    old, _ = plans.plan(item, "12:00")
    _, morning = plans.plan(item, "08:00")
    plans.ok(plans.take(morning, day(), batch))
    seen = next(row for row in plans.plans() if row["id"] == old)
    body = stock.payload("plan.create", item_id=item, dose="2", starts_on=day(-1), zone=ZONE,
                         slots=times("13:00", starts_on=day(first), ends_on=None if last is None else day(last)),
                         replaces={"plan_id": old, "base_version": seen["version"]})
    plans.ok(body)
    assert times_on(plans, 0) == ["08:00"]
    assert "13:00" in times_on(plans, first)
    stock.check_ledger(batch, "9", 2)


def test_one_version_of_a_plan_is_replaced_once_and_only_within_its_course(plans):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    plan, slot = plans.plan(item, ends_on=day())
    plans.ok(plans.take(slot, day(), batch))
    seen, = plans.plans()
    replies = []
    for value in ("08:00", "09:00"):
        body = stock.payload("plan.create", item_id=item, dose="2", starts_on=day(1), zone=ZONE, slots=times(value),
                             replaces={"plan_id": plan, "base_version": seen["version"]})
        replies.append((stock.send(body).status_code, stock.send(body).json()["reason"]))
    assert replies == [(422, "day_outside_plan")] * 2
    assert times_on(plans, 1) == []
    current, = plans.plans()
    assert (current["version"], current["ends_on"], current["dose"]) == (seen["version"], day(), "1")


def test_two_replacements_of_the_last_day_never_both_apply(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plan, _ = plans.plan(item, ends_on=day())
    seen, = plans.plans()
    bodies = [new_dose(plans, item, seen, [value], ends_on=day()) for value in ("08:00", "09:00")]
    plans.ok(bodies[0])
    refusal = plans.refuse(bodies[1], 409, "stale_version")
    assert refusal["server_version"] > seen["version"] and times_on(plans, 0) == ["08:00"]
    assert plans.ok(bodies[0])["status"] == "applied" and times_on(plans, 0) == ["08:00"]


@pytest.mark.parametrize("change", ["starts later", "ends earlier", "has ended"])
def test_a_client_that_knows_no_days_of_a_time_cannot_change_them(plans, change):
    """The Web client of stage 6.1 sent every time without its days, even with the current version."""
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plan, _, noon = plans.plan(item, "08:00", "12:00")
    if change == "starts later":
        plans.ok(stock.payload("slot.add", plan_id=plan, local_time="20:00", starts_on=day(1)))
    else:
        plans.ok(stock.payload("slot.end", noon, base_version=1, last_day=day(3 if change == "ends earlier" else -1)))
    seen, = plans.plans()
    shown = [slot["local_time"] for slot in seen["slots"]]
    before = [times_on(plans, offset) for offset in range(6)]
    plans.refuse(new_dose(plans, item, seen, shown), 409, "slot_days_changed")
    assert [times_on(plans, offset) for offset in range(6)] == before
    current, = plans.plans()
    assert (current["version"], current["dose"]) == (seen["version"], "1")
    # A client that names the first day has seen the days, so the change is meant.
    changed = {"starts later": "20:00", "ends earlier": "12:00", "has ended": "12:00"}[change]
    body = new_dose(plans, item, seen, [])
    body["slots"] = times(*(value for value in shown if value != changed)) + times(changed, starts_on=day())
    plans.ok(body)
    assert {tuple(times_on(plans, offset)) for offset in range(6)} == {tuple(shown)}
    # Its first day is that of the plan, not one of its own.
    assert all(slot["added_on"] is None for slot in plans.plans()[0]["slots"])


@pytest.mark.parametrize("null_first", [False, True])
def test_null_and_omitted_slot_starts_have_the_same_effect_and_replay(plans, null_first):
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    old, _ = plans.plan(item, "08:00")
    plans.ok(stock.payload("slot.add", plan_id=old, local_time="20:00", starts_on=day(1)))
    seen, = plans.plans()
    omitted = new_dose(plans, item, seen, ["08:00", "20:00"])
    morning, evening = omitted["slots"]
    with_null = {**omitted, "slots": [morning, {**evening, "starts_on": None}]}
    first, second = (with_null, omitted) if null_first else (omitted, with_null)

    refusal = plans.refuse(first, 409, "slot_days_changed")
    assert plans.refuse(second, 409, "slot_days_changed") == refusal
    url = f"/v1/households/{stock.household}/commands?resolve_only=true"
    for body in (first, second):
        status = stock.client.post(url, json=body, headers=stock.alice)
        assert (status.status_code, status.json()) == (409, refusal)
    plans.refuse({**second, "command_id": str(uuid4())}, 409, "slot_days_changed")
    assert plans.plans() == [seen]
    assert times_on(plans, 0) == ["08:00"] and times_on(plans, 1) == ["08:00", "20:00"]

    # A concrete date is a different decision; a new command that preserves tomorrow is valid.
    dated = {**omitted, "slots": [morning, {**evening, "starts_on": day(1)}]}
    plans.refuse(dated, 409, "command_id_conflict")
    dated["command_id"] = str(uuid4())
    applied = plans.ok(dated)
    as_null = {**dated, "slots": [{**morning, "starts_on": None}, dated["slots"][1]]}
    resolved = stock.client.post(url, json=as_null, headers=stock.alice)
    assert (resolved.status_code, resolved.json()) == (200, applied)
    assert plans.ok(as_null) == applied
    assert times_on(plans, 0) == ["08:00"] and times_on(plans, 1) == ["08:00", "20:00"]
    stock.check_ledger(batch, "10", 1)


# The transfer of local reminders

def test_a_transfer_is_refused_once_the_marks_it_was_based_on_have_changed(local):
    stock, source = local.api, {"plan": local.source, "zone": ZONE}

    def shown():
        return [{"id": row["id"], "version": row["version"]} for row in local.post(source, "/status").json()["taken_today"]]

    plan, slot = local.plan(local.item, "19:59", dose="0.02", starts_on=day())
    stale = local.body()
    assert local.post(source, "/status").json()["taken_today"] == []
    # Another device marks the dose that the form still calls open.
    local.ok(local.take(slot, day(), local.batch))
    reply = local.post(stale)
    assert (reply.status_code, reply.json().get("detail")) == (409, "marks_changed"), reply.text
    assert len(local.plans()) == 1 and local.moved() == []
    seen = shown()
    # The mark is withdrawn: an answer that relied on it is outdated as well.
    local.ok(local.undo(slot, day(), 1))
    body = local.body(marks=seen, already_counted=["evening"])
    assert local.post(body).json().get("detail") == "marks_changed"
    local.ok(local.take(slot, day(), local.batch, 2))
    assert local.post(local.body(marks=seen)).json().get("detail") == "marks_changed", "the same dose, marked anew"
    body = local.body(marks=shown())
    receipt = local.post(body)
    assert receipt.status_code == 200, receipt.text
    assert local.post(body).json() == receipt.json()
    assert [row["local_time"] for row in local.intakes() if row["state"] == "taken"] == ["19:59"]


def test_a_transfer_sees_a_dose_whose_zone_has_another_date(local, monkeypatch):
    monkeypatch.setattr(schedule, "now", lambda: LATE)
    _, slot = local.plan(local.item, "20:00", dose="0.02", starts_on=day(), zone="Europe/Berlin")
    local.ok(local.take(slot, day(), local.batch))
    status = local.post({"plan": local.source, "zone": ZONE}, "/status").json()
    assert [(row["time"], row["local_day"]) for row in status["taken_today"]] == [("20:00", day())]
    assert local.post(local.body(starts_on=day(1))).json().get("detail") == "marks_changed"


def test_the_second_part_of_a_transfer_has_to_know_the_dose_counted_by_the_first(local):
    """The morning was already taken before the import, and both reminders are for the same medicine."""
    def part(name, at="20:00", **fields):
        return local.body(groups=[{"dose": "0.02", "reminders": [{"id": name, "time": at}]}], **fields)

    first = local.post(part("morning", "08:00"))
    assert first.status_code == 200, first.text
    shown = local.post({"plan": local.source, "zone": ZONE}, "/status").json()["taken_today"]
    assert [(row["time"], row["version"], row["quantity"]) for row in shown] == [("08:05", 0, "0.02")]
    assert local.post(part("evening")).json().get("detail") == "marks_changed"
    second = local.post(part("evening", marks=[{"id": row["id"], "version": row["version"]} for row in shown]))
    assert second.status_code == 200, second.text


# The confirmed expiry of a batch

def test_consent_to_an_expired_batch_covers_only_the_expiry_that_was_shown(plans):
    stock = plans.api
    place, item, _ = stock.start_stock("5")
    batch = stock.apply("batch.add", item_id=item, batch={
        "place_id": place, "expiry": {"precision": "day", "value": day(-1)}, "opening_quantity": "5"})
    _, slot = plans.plan(item)
    # Another device corrects the date while the question is on the screen.
    stock.apply("batch.update", batch, base_version=2, expiry={"precision": "day", "value": day(-300)})
    old = plans.take(slot, day(), batch, confirm_expired=True, confirmed_expiry=day(-1))
    plans.refuse(old, 409, "expired_batch")
    assert Decimal(stock.batch(batch)["balance"]) == 5 and plans.intakes()[0]["state"] == "unmarked"
    plans.ok(plans.take(slot, day(), batch, confirm_expired=True, confirmed_expiry=day(-300)))
    assert Decimal(stock.batch(batch)["balance"]) == 4


# One rule for how far back a dose can be marked

@pytest.mark.parametrize("age", [366, 367, 800])
def test_a_dose_shown_as_editable_can_be_checked_and_marked(hand, monkeypatch, age):
    plans, stock = hand.plans, hand.api
    _, item, batch = stock.start_stock("10")
    plan, slot = plans.plan(item, starts_on=day())
    seen = hand.debit(batch)
    monkeypatch.setattr(schedule, "now", lambda: MIDDAY + timedelta(days=age))
    assert plans.intakes()[0]["editable"] is True
    listed = hand.listed(slot)
    assert listed.status_code == 200 and [row["id"] for row in listed.json()["items"]] == [seen]
    plans.refuse(plans.take(slot, day(), batch), 409, "manual_debits_changed")
    plans.ok(plans.take(slot, day(), batch, **answers(same=[seen])))
    assert hand.balance(batch) == 9


def test_days_that_can_never_be_marked_are_refused_with_their_reason(hand):
    plans = hand.plans
    _, item, _ = hand.api.start_stock("10")
    _, slot = plans.plan(item, starts_on=day(-3), ends_on=day(5))
    for local_day in (day(-4), day(6), "0001-01-01", "9999-12-31"):
        reply = hand.listed(slot, local_day)
        assert (reply.status_code, reply.json().get("detail")) == (422, "day_outside_plan"), local_day


def test_more_decreases_than_one_command_can_answer_have_a_reason_of_their_own(hand, monkeypatch):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot = plans.plan(item)
    monkeypatch.setattr(schedule, "MAX_ANSWERS", 2, raising=False)
    seen = [hand.debit(batch) for _ in range(3)]
    assert len(hand.listed(slot).json()["items"]) == 3
    # Asking again would never help, so the refusal does not ask to.
    plans.refuse(plans.take(slot, day(), batch, **answers(separate=seen[:2])), 409, "manual_debits_limit")
    assert hand.balance(batch) == 7


def test_a_new_time_can_be_bound_to_the_plan_that_was_shown(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plan, _ = plans.plan(item)
    seen, = plans.plans()
    add = {"plan_id": plan, "starts_on": day(1), "plan_version": seen["version"]}
    first = stock.payload("slot.add", local_time="09:00", **add)
    plans.ok(first)
    # Another device has just moved the dose to 09:00; this one moves it to 09:30.
    plans.refuse(stock.payload("slot.add", local_time="09:30", **add), 409, "stale_version")
    assert plans.ok(first)["status"] == "applied" and times_on(plans, 1) == ["08:00", "09:00"]


# Commands of clients released earlier keep their identity

def test_a_command_of_an_earlier_release_is_recognised_when_it_is_repeated(hand):
    """Hashes were computed with the code of 336b8ac: a changed one would turn a repeat into a second dose."""
    ids = [str(UUID(int=number)) for number in range(1, 9)]
    base = {"command_id": ids[0], "entity_id": ids[1], "cabinet_id": ids[2]}
    known = {
        "5256f4392548ff6f02d314f5a3755e1c83674c9194d0f58ff61bb10d7b6bd70c": {
            **base, "kind": "intake.take", "slot_id": ids[3], "local_day": "2026-03-10", "base_version": 0,
            "batch_id": ids[4], "confirm_expired": True},
        "1a4c84b949376577e7cfcb1df47d48342b3e2648b78e6a64cbf1d880605d067e": {
            **base, "kind": "intake.undo", "base_version": 1},
        "5479c5c048cce146c3c7332496d9c875be5b00e5027be023037d9c660f2c4f25": {
            **base, "kind": "plan.create", "item_id": ids[3], "dose": "1.50", "starts_on": "2026-03-10", "zone": ZONE,
            "slots": [{"id": ids[5], "local_time": "08:00"}], "replaces": {"plan_id": ids[6], "base_version": 2}},
        "3cfdab40f89beeb392e1597e5537666794e7f21720657d363fbcd1153ec06f58": {
            **base, "kind": "slot.add", "plan_id": ids[6], "local_time": "09:00", "starts_on": "2026-03-10"},
        "6356f5ec26d994a02696f0d721bfac787ac7b7c5e33ded90788fb6fdbe20da48": {
            **base, "kind": "slot.end", "base_version": 1, "last_day": "2026-03-10"},
    }

    def request_hash(household, body):
        command = TypeAdapter(InventoryCommand).validate_python(body)
        payload = {"household_id": household, **command.model_dump(mode="json", exclude={"command_id"})}
        return sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    assert {key: request_hash(ids[7], body) for key, body in known.items()} == {key: key for key in known}

    plans, stock = hand.plans, hand.api
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item)
    body = plans.take(slot, day(), batch)
    first = plans.ok(body)
    with stock.owner.connect() as db:
        stored = db.scalar(text("SELECT request_hash FROM sync.commands WHERE id = :id"), {"id": body["command_id"]})
    assert stored == request_hash(stock.household, body)
    # The same dose arrives again by both roads, and "none were shown" is not the same statement as "nothing was asked".
    url = f"/v1/households/{stock.household}/commands?resolve_only=true"
    assert plans.ok(body) == first == stock.client.post(url, headers=stock.alice, json=body).json()
    plans.refuse({**body, "manual_debits": []}, 409, "command_id_conflict")
    assert hand.balance(batch) == 9


def test_an_earlier_transfer_keeps_its_hash(local):
    old = local.body()
    dumped = TransferBody.model_validate(old).model_dump(mode="json")
    assert "marks" not in dumped and dumped["debits"] == []
    assert TransferBody.model_validate({**old, "marks": []}).model_dump(mode="json")["marks"] == []


def until_decided(stock, body):
    """What a client does after a 503: nothing was recorded, so the same command is sent again."""
    for _ in range(10):
        reply = stock.send(body)
        if reply.status_code != 503:
            return reply.json()
        assert reply.json() == {"detail": "Inventory temporarily unavailable"}
    pytest.fail("the household stayed locked")


def test_a_command_that_gave_up_waiting_records_nothing_and_can_be_repeated(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plans.plan(item, ends_on=day(9))
    before, = plans.plans()
    body = new_dose(plans, item, before, ["10:00"], ends_on=day(9))
    with stock.owner.connect() as holder:
        holder.execute(text("SELECT id FROM app.households WHERE id = :id FOR UPDATE"), {"id": stock.household})
        reply = stock.send(body)
        holder.rollback()
    assert (reply.status_code, reply.json()) == (503, {"detail": "Inventory temporarily unavailable"})
    assert plans.plans() == [before]
    first = plans.ok(body)
    after = plans.plans()
    assert stock.send(body).json() == first
    assert plans.plans() == after and len(times_on(plans, 1)) == 1


def test_parallel_replacements_apply_once(plans):
    """Four devices replace the same plan at the same moment, each with another time."""
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plans.plan(item, ends_on=day(9))
    seen, = plans.plans()
    bodies = [new_dose(plans, item, seen, [f"1{hour}:00"], ends_on=day(9)) for hour in range(4)]
    gate = Barrier(4)

    def run(body):
        gate.wait()
        return until_decided(stock, body)

    with ThreadPoolExecutor(4) as pool:
        replies = list(pool.map(run, bodies))
    assert sorted(row["reason"] or "" for row in replies) == ["", *["stale_version"] * 3]
    assert len(times_on(plans, 1)) == 1


def test_two_devices_do_not_each_remove_a_time_of_the_same_plan(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plan, morning, evening = plans.plan(item, "08:00", "20:00")
    seen, = plans.plans()
    # Each of them removes the time it believes to be the spare one.
    bodies = [stock.payload("slot.end", slot, base_version=1, plan_version=seen["version"], last_day=day())
              for slot in (morning, evening)]
    gate = Barrier(2)

    def run(body):
        gate.wait()
        return until_decided(stock, body)

    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(run, bodies))
    assert sorted(row["reason"] or "" for row in replies) == ["", "stale_version"]
    assert len(times_on(plans, 1)) == 1
    for body, reply in zip(bodies, replies):
        assert stock.send(body).json() == reply


@pytest.mark.parametrize("first", ["mark", "transfer"])
def test_a_transfer_waiting_behind_a_mark_judges_the_state_after_it(local, first):
    """Both requests are already on their way and wait for the same household, in a known order."""
    stock = local.api
    _, slot = local.plan(local.item, "19:59", dose="0.02", starts_on=day())
    mark, move = local.take(slot, day(), local.batch), local.body()
    actions = {"mark": lambda: stock.send(mark), "transfer": lambda: local.post(move)}
    replies = {}
    with stock.owner.connect() as holder, ThreadPoolExecutor(2) as pool:
        holder.execute(text("SELECT id FROM app.households WHERE id = :id FOR UPDATE"), {"id": stock.household})
        for number, name in enumerate(sorted(actions, key=lambda name: name != first), 1):
            replies[name] = pool.submit(actions[name])
            for _ in range(200):
                holder.execute(text("SELECT pg_stat_clear_snapshot()"))
                if holder.scalar(text("""SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a USING (pid)
                                         WHERE NOT l.granted AND a.datname = current_database()""")) == number:
                    break
                sleep(0.02)
            else:
                pytest.fail(f"{name} is not waiting for the household")
        holder.rollback()
        marked, moved = replies["mark"].result(), replies["transfer"].result()
    assert marked.json()["status"] == "applied"
    if first == "mark":
        assert (moved.status_code, moved.json().get("detail")) == (409, "marks_changed")
        assert local.moved() == []
    else:
        assert moved.status_code == 200, moved.text


def test_every_command_of_the_transfer_is_refused_on_an_unknown_schema(local, monkeypatch):
    """Complete and valid requests, so nothing but the schema can be the reason."""
    stock, source = local.api, {"plan": local.source}
    legacy = f"/v1/households/{stock.household}/cabinets/{stock.cabinet}"
    routes = [("POST", "/legacy-schedule", local.body()),
              ("POST", "/legacy-schedule/resolve", {"command_id": str(uuid4())}),
              ("DELETE", "/legacy-import/history", None)]
    monkeypatch.setattr(stock.client.app.state.schema_contract, "holds", lambda *_args, **_fields: False)
    for method, path, body in routes:
        reply = stock.client.request(method, legacy + path, headers=stock.alice, json=body)
        assert (reply.status_code, reply.json()) == (503, {"detail": "schema_incompatible"}), (path, reply.text)
    monkeypatch.undo()
    monkeypatch.setattr(schedule, "now", lambda: MIDDAY)
    assert local.moved() == []
    assert local.post(routes[0][2]).status_code == 200
