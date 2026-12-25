"""Stage 6.1.1: decreases made by hand, schedule changes and the database contract."""

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from alembic import command
from pydantic import TypeAdapter
from sqlalchemy import text

from test_inventory_api import inventory
from test_legacy_import import api
from test_legacy_schedule import local
from test_schedule import MIDDAY, ZONE, day, plans
from timed.inventory import schedule
from timed.inventory.models import InventoryCommand

VERIFY_DATA = Path(__file__).resolve().parents[2] / "database/verify_data.sql"


class Hand:
    """Stock decreased with the button in the cabinet."""

    def __init__(self, plans):
        self.plans, self.api = plans, plans.api

    def debit(self, batch, quantity="1", *, at=None, headers=None):
        body = self.api.payload("stock.debit", batch, quantity=quantity,
                                base_version=self.api.batch(batch)["version"])
        self.plans.ok(body, headers=headers)
        with self.api.owner.begin() as db:
            movement = db.scalar(text("SELECT id FROM app.movements WHERE command_id = :id"), {"id": body["command_id"]})
            db.execute(text("ALTER TABLE app.movements DISABLE TRIGGER USER"))
            # The clock of these tests stands still while the ledger uses the real one.
            db.execute(text("UPDATE app.movements SET occurred_at = :at WHERE id = :id"),
                       {"id": movement, "at": at or MIDDAY})
            db.execute(text("ALTER TABLE app.movements ENABLE TRIGGER USER"))
        return str(movement)

    def listed(self, slot, local_day=None, **kwargs):
        return self.api.get(f"/cabinets/{self.api.cabinet}/manual-debits", slot_id=slot,
                            local_day=local_day or day(), **kwargs)

    def ledger(self, batch):
        with self.api.owner.connect() as db:
            return [(row.kind, str(row.delta)) for row in db.execute(text("""
                SELECT m.kind, trim_scale(m.delta) AS delta FROM app.movements m JOIN sync.changes c
                  ON c.entity = 'movements' AND c.entity_id = m.id WHERE m.batch_id = :batch ORDER BY c.cursor
            """), {"batch": batch})]

    def balance(self, batch):
        return Decimal(self.api.batch(batch)["balance"])

    def verify(self):
        script = VERIFY_DATA.read_text(encoding="utf-8")
        check = script[script.index("DO $check$"):script.index("END $check$;") + len("END $check$;")]
        with self.api.owner.connect() as db:
            db.exec_driver_sql(check, execution_options={"no_parameters": True})


def answers(same=(), separate=(), partial=False):
    return {"manual_debits": [{"id": key, "answer": "same"} for key in same]
            + [{"id": key, "answer": "separate"} for key in separate], **({"confirm_partial": True} if partial else {})}


@pytest.fixture
def hand(plans):
    helper = Hand(plans)
    yield helper
    helper.verify()


# R2-2: the server asks about every decrease made by hand

def test_unanswered_debit_stops_the_dose_and_changes_nothing(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot = plans.plan(item)
    first = hand.debit(batch)
    plans.refuse(plans.take(slot, day(), batch), 409, "manual_debits_changed")
    # A decrease made on another device after the page was loaded.
    second = hand.debit(batch, at=MIDDAY + timedelta(minutes=1))
    plans.refuse(plans.take(slot, day(), batch, **answers(separate=[first])), 409, "manual_debits_changed")
    assert hand.balance(batch) == 8 and plans.intakes()[0]["state"] == "unmarked"
    row, _ = hand.listed(slot).json()["items"]
    assert (row["id"], row["batch_id"], row["quantity"], row["countable"]) == (first, batch, "1", True)
    plans.ok(plans.take(slot, day(), batch, **answers(separate=[first, second])))
    assert hand.balance(batch) == 7


def test_same_dose_is_debited_once_and_history_only_grows(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot = plans.plan(item)
    seen = hand.debit(batch)
    before = hand.ledger(batch)
    body = plans.take(slot, day(), batch, **answers(same=[seen]))
    first = plans.ok(body)
    assert hand.balance(batch) == 9
    assert hand.ledger(batch) == before + [("reversal", "1"), ("take", "-1")]
    # A lost answer: the repeated command returns the stored result and moves nothing.
    assert plans.ok(body) == first
    url = f"/v1/households/{hand.api.household}/commands?resolve_only=true"
    assert hand.api.client.post(url, headers=hand.api.alice, json=body).json() == first
    assert len(hand.ledger(batch)) == len(before) + 2
    changed = {**body, **answers(separate=[seen])}
    plans.refuse(changed, 409, "command_id_conflict")
    assert hand.listed(slot).json()["items"] == []


@pytest.mark.parametrize("stock, dose, debits, after, entries", [
    ("10", "1", ["0.5"], "9", ["0.5", "-1"]),
    ("4", "1", ["4"], "0", ["4", "-3", "-1"]),
    ("10", "2", ["0.5", "1"], "8", ["0.5", "1", "-2"]),
    ("10", "2", ["1.5", "1"], "7.5", ["1.5", "1", "-0.5", "-2"]),
])
def test_partial_counting_and_withdrawing_the_mark(hand, stock, dose, debits, after, entries):
    plans = hand.plans
    _, item, batch = hand.api.start_stock(stock)
    _, slot = plans.plan(item, dose=dose)
    # Different moments: entries follow the order of the decreases.
    seen = [hand.debit(batch, quantity, at=MIDDAY + timedelta(minutes=minute)) for minute, quantity in enumerate(debits)]
    decreased, before = hand.balance(batch), len(hand.ledger(batch))
    # The amounts differ from the dose, so the user has to confirm how they are split.
    plans.refuse(plans.take(slot, day(), batch, **answers(same=seen)), 409, "partial_count_unconfirmed")
    assert hand.balance(batch) == decreased
    plans.ok(plans.take(slot, day(), batch, **answers(same=seen, partial=True)))
    assert hand.balance(batch) == Decimal(after)
    credited = min(sum(map(Decimal, debits)), Decimal(dose))
    assert Decimal(plans.intakes()[0]["replaced_debit"]) == credited
    assert [delta for _, delta in hand.ledger(batch)[before:]] == entries
    # Withdrawing the mark brings back the state before it: the medicine had already left the cabinet.
    plans.ok(plans.undo(slot, day(), 1))
    assert hand.balance(batch) == decreased and plans.intakes()[0]["state"] == "unmarked"
    # The decrease is open again, so marking once more asks again and still debits once.
    with hand.api.owner.begin() as db:
        db.execute(text("ALTER TABLE app.movements DISABLE TRIGGER USER"))
        db.execute(text("UPDATE app.movements SET occurred_at = :at WHERE kind = 'adjust'"), {"at": MIDDAY})
        db.execute(text("ALTER TABLE app.movements ENABLE TRIGGER USER"))
    plans.refuse(plans.take(slot, day(), batch, 2), 409, "manual_debits_changed")
    again = [row["id"] for row in hand.listed(slot).json()["items"]]
    assert not set(again) & set(seen)
    plans.ok(plans.take(slot, day(), batch, 2, **answers(same=again, partial=True)))
    assert hand.balance(batch) == Decimal(after)
    plans.ok({**plans.undo(slot, day(), 3), "medicine_returned": True})
    assert hand.balance(batch) == Decimal(after) + Decimal(dose)


def test_ordinary_undo_still_returns_the_dose(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, slot = plans.plan(item)
    seen = hand.debit(batch)
    plans.ok(plans.take(slot, day(), batch, **answers(separate=[seen])))
    assert hand.balance(batch) == 8 and plans.intakes()[0]["replaced_debit"] is None
    plans.ok(plans.undo(slot, day(), 1))
    assert hand.balance(batch) == 9


def test_one_debit_never_counts_as_two_doses(hand):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("10")
    _, morning, evening = plans.plan(item, "08:00", "20:00")
    seen = hand.debit(batch)
    plans.ok(plans.take(morning, day(), batch, **answers(same=[seen])))
    plans.refuse(plans.take(evening, day(), batch, **answers(same=[seen])), 409, "manual_debits_changed")
    plans.ok(plans.take(evening, day(), batch, **answers(separate=[seen])))
    assert hand.balance(batch) == 8
    # Every decrease can be reversed once, whatever the server code does.
    plans.refuse(plans.take(morning, day(-1), batch, **answers(same=[seen])), 409, "manual_debits_changed")


def test_window_follows_the_day_of_the_dose_across_midnight(hand, monkeypatch):
    plans = hand.plans
    _, item, batch = hand.api.start_stock("20")
    _, late, early = plans.plan(item, "23:00", "00:30")
    seen = hand.debit(batch, at=datetime(2026, 3, 9, 17, 50, tzinfo=UTC))  # 23:50 the evening before
    plans.refuse(plans.take(early, day(), batch), 409, "manual_debits_changed")
    plans.refuse(plans.take(late, day(-1), batch), 409, "manual_debits_changed")
    body = plans.take(late, day(-1), batch, **answers(same=[seen]))
    plans.ok(body)
    plans.ok(plans.take(early, day(), batch))
    assert hand.balance(batch) == 18
    # An earlier decrease is not asked about, and the answer survives the next midnight.
    hand.debit(batch, at=datetime(2026, 3, 8, 6, tzinfo=UTC))
    plans.ok(plans.take(early, day(-1), batch))
    monkeypatch.setattr(schedule, "now", lambda: MIDDAY + timedelta(days=1))
    assert plans.ok(body)["status"] == "applied"
    assert hand.balance(batch) == 16


def test_other_batches_and_namesakes_are_only_a_question(hand):
    plans, stock = hand.plans, hand.api
    place, item, batch = stock.start_stock("10")
    second = stock.apply("batch.add", item_id=item, batch={"place_id": place, "opening_quantity": "10"})

    def another(name, unit="pack"):
        created = str(uuid4())
        stock.apply("item.create", display_name=name, unit=unit, batch_id=created,
                    batch={"place_id": place, "opening_quantity": "10"})
        return created

    namesake, tablets = another("synthetic  STOCK"), another("Synthetic stock", "legacy_tablet")
    unrelated, volume = another("Synthetic stock 500"), another("Synthetic stock", "legacy_ml")
    _, slot = plans.plan(item)
    own, twin, loose = hand.debit(second), hand.debit(namesake), hand.debit(tablets)
    hand.debit(unrelated), hand.debit(volume)
    listed = {row["id"]: row["countable"] for row in hand.listed(slot).json()["items"]}
    assert listed == {own: True, twin: False, loose: False}
    for same, chosen in ((twin, batch), (twin, namesake), (own, batch)):
        rest = [key for key in listed if key != same]
        body = plans.take(slot, day(), chosen, **answers(same=[same], separate=rest))
        reply = stock.send(body)
        assert reply.json()["reason"] == ("batch_mismatch" if chosen == namesake else "debit_not_countable")
    plans.ok(plans.take(slot, day(), second, **answers(same=[own], separate=[twin, loose])))
    assert [hand.balance(key) for key in (batch, second, namesake, tablets)] == [10, 9, 9, 9]


def test_family_cabinet_reveals_nothing_and_counts_nothing(hand):
    plans, stock = hand.plans, hand.api
    stock.share_cabinet("editor")
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item)
    _, hers = plans.plan(item, headers=stock.bob)
    mine, other = hand.debit(batch), hand.debit(batch, headers=stock.bob)

    def seen_by_bob():
        history = stock.cabinet_get(f"/batches/{batch}/movements", headers=stock.bob).json()
        return history, hand.listed(hers, headers=stock.bob).json()

    before = seen_by_bob()
    assert [row["countable"] for row in before[1]["items"]] == [False, False]
    # Counting would leave a visible trace once the mark is withdrawn, so a shared cabinet has no such answer.
    for same, separate in ((mine, other), (other, mine)):
        plans.refuse(plans.take(slot, day(), batch, **answers([same], [separate])), 409, "debit_not_countable")
    plans.ok(plans.take(slot, day(), batch, **answers(separate=[mine, other])))
    plans.ok(plans.undo(slot, day(), 1))
    assert seen_by_bob() == before
    refusal = plans.take(hers, day(), batch)
    assert stock.send(refusal, headers=stock.bob).json()["reason"] == "manual_debits_changed"
    # Someone else's plan is as unknown as one that does not exist.
    foreign, missing = hand.listed(slot, headers=stock.bob), hand.listed(str(uuid4()), headers=stock.bob)
    assert foreign.status_code == missing.status_code == 404 and foreign.json() == missing.json()


def test_list_of_debits_follows_the_mode_and_is_never_stored(hand):
    _, item, batch = hand.api.start_stock("10")
    _, slot = hand.plans.plan(item)
    hand.debit(batch)
    reply = hand.listed(slot)
    assert reply.status_code == 200 and reply.headers["cache-control"] == "no-store"
    assert hand.listed(slot, "2036-01-01").status_code == 422
    state = hand.api.client.app.state
    state.schedule_mode = "read_only"
    assert hand.listed(slot).status_code == 200
    state.schedule_mode = "off"
    assert hand.listed(slot).status_code == 404


@pytest.mark.parametrize("kind", ["two doses", "one dose", "dose and debit"])
def test_parallel_requests_debit_once(hand, kind):
    plans, stock = hand.plans, hand.api
    _, item, batch = stock.start_stock("30")
    _, morning, evening = plans.plan(item, "08:00", "20:00")
    for offset in range(-2, 1):
        seen, start = hand.debit(batch, at=MIDDAY + timedelta(days=offset)), hand.balance(batch)
        open_now = [row["id"] for row in hand.listed(morning, day(offset)).json()["items"]]
        reply = answers([seen], [key for key in open_now if key != seen])
        bodies = [plans.take(morning, day(offset), batch, **reply), plans.take(evening, day(offset), batch, **reply)]
        if kind == "one dose":
            bodies[1] = plans.take(morning, day(offset), batch, **reply)
        if kind == "dose and debit":
            bodies[1] = stock.payload("stock.debit", batch, base_version=stock.batch(batch)["version"], quantity="1")
        gate = Barrier(2)

        def run(body):
            gate.wait()
            return stock.send(body).json()

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(run, bodies))
        applied = [row["status"] == "applied" for row in results]
        assert sum(applied) == 1, results
        assert {row["reason"] for row in results} <= {None, "manual_debits_changed", "stale_version"}
        # Counting replaces the earlier decrease; only a separate decrease lowers the stock further.
        assert hand.balance(batch) == start - (1 if kind == "dose and debit" and applied[1] else 0)
        hand.verify()
        if kind == "dose and debit":
            break


def test_commands_sent_before_the_update_keep_their_hash():
    """An unset later field must stay out of the hash, or a repeated old command would look changed."""
    ids = [str(UUID(int=number)) for number in range(1, 7)]
    base = {"protocol_version": 1, "command_id": ids[0], "entity_id": ids[1], "cabinet_id": ids[2]}
    old = {
        "take": {**base, "kind": "intake.take", "slot_id": ids[3], "local_day": "2026-03-10", "base_version": 0,
                 "batch_id": ids[4], "taken_at": None, "confirm_expired": False},
        "undo": {**base, "kind": "intake.undo", "base_version": 1},
        "plan": {**base, "kind": "plan.create", "item_id": ids[3], "dose": "1", "starts_on": "2026-03-10",
                 "ends_on": None, "zone": ZONE, "visibility": "private", "replaces": None, "additional_dose": False,
                 "slots": [{"id": ids[5], "local_time": "08:00", "remind_before_min": None}]},
    }
    parse = TypeAdapter(InventoryCommand).validate_python
    for body in old.values():
        assert parse(body).model_dump(mode="json") == body
    changed = {**old["plan"], "slots": [{**old["plan"]["slots"][0], "starts_on": "2026-03-11"}]}
    for body in ({**old["take"], "manual_debits": []}, {**old["take"], "confirm_partial": True}, {**old["undo"], "medicine_returned": True}, changed):
        dumped = parse(body).model_dump(mode="json")
        assert dumped not in old.values() and len(sha256(json.dumps(dumped).encode()).hexdigest()) == 64


def test_repeated_answer_is_invalid(hand):
    _, item, batch = hand.api.start_stock("10")
    _, slot = hand.plans.plan(item)
    seen = hand.debit(batch)
    for bad in (answers([seen], [seen]), {"manual_debits": [{"id": seen, "answer": "yes"}]}):
        assert hand.api.send(hand.plans.take(slot, day(), batch, **bad)).status_code == 422


def test_account_with_counted_debits_can_be_erased(hand):
    plans, stock = hand.plans, hand.api
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item)
    seen = hand.debit(batch, "3")
    plans.ok(plans.take(slot, day(), batch, **answers(same=[seen], partial=True)))
    plans.ok(plans.undo(slot, day(), 1))
    with stock.owner.begin() as db:
        db.execute(text("SELECT app.erase_account(:id)"), {"id": stock.profile["id"]})
        assert db.scalar(text("SELECT count(*) FROM app.movements")) == 0


# R2-3, R2-5 and R2-9: changing a schedule

def slots_of(plan):
    return {row["local_time"]: row for row in plan["slots"]}


def test_changing_a_dose_keeps_the_days_of_every_time(plans):
    stock = plans.api
    _, item, _ = stock.start_stock("10")
    plan, *_ = plans.plan(item, "08:00", "12:00")
    plans.ok(stock.payload("slot.add", plan_id=plan, local_time="21:00", starts_on=day(1)))
    noon = slots_of(plans.plans()[0])["12:00"]
    plans.ok(stock.payload("slot.end", noon["id"], base_version=1, last_day=day(3)))
    old, = plans.plans()
    assert [row["added_on"] for row in old["slots"]] == [None, None, day(1)]

    def shown():
        return {offset: [row["local_time"] for row in plans.intakes(day(offset))] for offset in (0, 1, 3, 4)}

    before = shown()
    times = [{"id": str(uuid4()), "local_time": row["local_time"],
              **({"starts_on": row["added_on"]} if row["added_on"] else {}),
              **({"ends_on": row["ends_on"]} if row["ends_on"] else {})} for row in old["slots"]]
    body = stock.payload("plan.create", item_id=item, dose="2", starts_on=day(), zone=ZONE, slots=times,
                         replaces={"plan_id": plan, "base_version": old["version"]})
    plans.ok(body)
    assert shown() == before == {0: ["08:00", "12:00"], 1: ["08:00", "12:00", "21:00"],
                                 3: ["08:00", "12:00", "21:00"], 4: ["08:00", "21:00"]}
    assert {row["quantity"] for row in plans.intakes()} == {"2"}


@pytest.mark.parametrize("dates", [{"starts_on": day(-4)}, {"ends_on": day(9)}, {"starts_on": day(3), "ends_on": day(2)}])
def test_time_must_stay_inside_its_plan(plans, dates):
    _, item, _ = plans.api.start_stock("10")
    body = plans.api.payload("plan.create", item_id=item, dose="1", starts_on=day(-3), ends_on=day(8), zone=ZONE,
                             slots=[{"id": str(uuid4()), "local_time": "08:00", **dates}])
    assert plans.api.send(body).status_code == 422


def test_a_time_that_was_not_due_today_needs_confirmation(plans):
    """A finished time and one that begins tomorrow must not silently become due today."""
    stock = plans.api
    _, item, batch = stock.start_stock("10")
    plan, finished, _ = plans.plan(item, "08:00", "20:00")
    _, noon = plans.plan(item, "12:00")
    plans.ok(stock.payload("slot.end", finished, base_version=1, last_day=day(-1)))
    plans.ok(stock.payload("slot.add", plan_id=plan, local_time="21:00", starts_on=day(1)))
    plans.ok(plans.take(noon, day(), batch))
    old = next(row for row in plans.plans() if row["id"] == plan)

    def change(*times, **fields):
        slots = [{"id": str(uuid4()), "local_time": value, **dates} for value, dates in times]
        return stock.payload("plan.create", item_id=item, dose="2", starts_on=day(), zone=ZONE, slots=slots,
                             replaces={"plan_id": plan, "base_version": old["version"]}, **fields)

    kept = ("20:00", {})
    for time in ("08:00", "21:00"):
        plans.refuse(change(kept, (time, {})), 409, "dose_marked_today")
    plans.ok(change(kept, ("08:00", {"starts_on": day(1)}), ("21:00", {"starts_on": day(1)})))
    assert [row["local_time"] for row in plans.intakes()] == ["12:00", "20:00"]


def test_dose_taken_in_another_zone_counts_for_the_same_moment(plans, monkeypatch):
    stock = plans.api
    monkeypatch.setattr(schedule, "now", lambda: datetime(2026, 3, 10, 20, tzinfo=UTC))
    _, item, batch = stock.start_stock("10")
    _, slot = plans.plan(item, zone="Europe/Berlin")
    plans.ok(plans.take(slot, day(), batch))  # 21:00 in Berlin is already the next day in Bishkek.
    body = stock.payload("plan.create", item_id=item, dose="1", starts_on=day(1), zone=ZONE,
                         slots=[{"id": str(uuid4()), "local_time": "09:00"}])
    plans.refuse(body, 409, "dose_marked_today")


def test_transfer_form_learns_about_doses_already_marked_on_the_server(local):
    source = {"plan": local.source, "zone": ZONE}
    assert local.post(source, "/status").json()["taken_today"] == []
    _, slot = local.plan(local.item, "09:00", dose="0.02", starts_on=day())
    local.ok(local.take(slot, day(), local.batch))
    assert local.post(source, "/status").json()["taken_today"] == [
        {"med_id": "first", "time": "09:00", "quantity": "0.02"}]


# R2-8: behaviour that no test protected

def test_command_left_pending_does_not_disturb_the_next_one(plans):
    stock = plans.api
    _, item, batch = stock.start_stock("5")
    _, slot = plans.plan(item)
    # Sorted before and after any new identifier, so neither order can hide a wrong choice.
    strays = [UUID(int=1), UUID(int=2**128 - 1)]
    with stock.client.app.state.database.transaction(actor_id=UUID(stock.profile["id"])) as session:
        for stray in strays:
            session.execute(text("""
                INSERT INTO sync.commands(id, household_id, actor_id, request_hash, status)
                VALUES (:id, :household, app.actor(), repeat('a', 64), 'pending')
            """), {"id": stray, "household": stock.household})
    body = plans.take(slot, day(), batch)
    plans.ok(body)
    with stock.owner.connect() as db:
        assert db.scalars(text("SELECT command_id::text FROM app.intake_events")).all() == [body["command_id"]]


def test_dose_counted_before_the_transfer_blocks_a_new_time_today(local):
    assert local.post(local.body()).status_code == 200
    plan, = local.plans()
    assert [row["state"] for row in local.intakes()] == ["counted_before", "unmarked"]
    add = {"plan_id": plan["id"], "local_time": "09:30"}
    local.refuse(local.api.payload("slot.add", starts_on=day(), **add), 409, "dose_marked_today")
    local.ok(local.api.payload("slot.add", starts_on=day(1), **add))


def test_member_never_learns_what_was_debited_for_a_shared_plan(plans):
    stock = plans.api
    stock.share_cabinet("editor")
    _, item, batch = stock.start_stock("5")
    plans.plan(item, visibility="family")
    stock.apply("stock.debit", batch, base_version=2, quantity="1")
    mine, = plans.plans()
    theirs, = plans.plans(headers=stock.bob)
    assert (mine["own"], mine["debited_today"]) == (True, "1")
    assert (theirs["own"], theirs["debited_today"]) == (False, None)


# R2-1: the database contract

READY = "/v1/health/ready"


def write(stock, batch):
    return stock.send(stock.payload("stock.debit", batch, base_version=stock.batch(batch)["version"], quantity="1"))


def test_older_schema_is_not_ready_and_refuses_writes_whole(inventory, local_postgresql):
    _, alembic, _ = local_postgresql
    _, _, batch = inventory.start_stock("5")
    assert inventory.client.get(READY).json() == {"status": "ok"}
    contract = inventory.client.app.state.schema_contract
    command.downgrade(alembic, "0008_legacy_cutover")
    try:
        reply = inventory.client.get(READY)
        assert (reply.status_code, reply.json()) == (503, {"status": "schema_incompatible"})
        assert contract.confirmed_at is None
        body = inventory.payload("stock.debit", batch, base_version=2, quantity="1")
        refused = inventory.send(body)
        assert (refused.status_code, refused.json()) == (503, {"detail": "schema_incompatible"})
        inventory.check_ledger(batch, "5", 1)
        with inventory.owner.connect() as db:
            assert db.scalar(text("SELECT count(*) FROM sync.commands WHERE id = :id"), {"id": body["command_id"]}) == 0
        # Reading and the process itself keep working.
        assert inventory.batch(batch)["balance"] == "5"
        assert inventory.client.get("/v1/health/live").status_code == 200
    finally:
        command.upgrade(alembic, "head")
    assert inventory.client.get(READY).status_code == 200
    assert inventory.send(body).status_code == 200  # The very same command succeeds after the migration.
    inventory.check_ledger(batch, "4", 2)


@pytest.mark.parametrize("change, restore", [
    ("ALTER TABLE app.movements DISABLE TRIGGER apply_delta", "ALTER TABLE app.movements ENABLE TRIGGER apply_delta"),
    ("REVOKE EXECUTE ON FUNCTION sync.bind_command(uuid) FROM timed_runtime",
     "GRANT EXECUTE ON FUNCTION sync.bind_command(uuid) TO timed_runtime"),
    ("ALTER TABLE app.occurrences DISABLE ROW LEVEL SECURITY", "ALTER TABLE app.occurrences ENABLE ROW LEVEL SECURITY"),
    ("ALTER POLICY event_read ON app.intake_events USING (true)",
     "ALTER POLICY event_read ON app.intake_events USING (app.allowed(household_id,false) AND "
     "EXISTS(SELECT FROM app.occurrences o WHERE o.id=occurrence_id))"),
    ("ALTER FUNCTION sync.record_change() SECURITY INVOKER", "ALTER FUNCTION sync.record_change() SECURITY DEFINER"),
    ("ALTER TABLE app.slots DROP CONSTRAINT slot_days", "ALTER TABLE app.slots ADD CONSTRAINT slot_days CHECK (ends_on>=starts_on)"),
])
def test_same_objects_with_weaker_rules_are_not_ready(inventory, change, restore):
    # A confirmation a moment ago must not hide the change.
    assert inventory.client.get(READY).json() == {"status": "ok"}
    with inventory.owner.begin() as db:
        db.execute(text(change))
    try:
        assert inventory.client.get(READY).json() == {"status": "schema_incompatible"}
    finally:
        with inventory.owner.begin() as db:
            db.execute(text(restore))
    assert inventory.client.get(READY).json() == {"status": "ok"}


def test_later_schema_is_accepted_only_after_it_was_tested(inventory):
    from timed.schema_contract import SchemaContract, digest
    _, _, batch = inventory.start_stock("5")
    state = inventory.client.app.state
    with inventory.owner.begin() as db:
        db.execute(text("CREATE TABLE app.synthetic_future (id uuid PRIMARY KEY, household_id uuid REFERENCES app.households)"))
    known = state.schema_contract
    try:
        assert inventory.client.get(READY).status_code == 503
        assert write(inventory, batch).status_code == 503
        with state.database.transaction() as session:
            state.schema_contract = SchemaContract(frozenset({digest(session)}))
        assert inventory.client.get(READY).status_code == 200
        assert write(inventory, batch).status_code == 200
        inventory.check_ledger(batch, "4", 2)
    finally:
        state.schema_contract = known
        with inventory.owner.begin() as db:
            db.execute(text("DROP TABLE app.synthetic_future"))
    assert inventory.client.get(READY).status_code == 200


def test_write_confirms_the_contract_again_once_it_is_no_longer_fresh(inventory, monkeypatch):
    from timed import schema_contract
    _, _, batch = inventory.start_stock("5")
    with inventory.owner.begin() as db:
        db.execute(text("ALTER TABLE app.movements DISABLE TRIGGER append_only"))
    try:
        monkeypatch.setattr(schema_contract, "CONFIRMED_SECONDS", 0)
        assert write(inventory, batch).status_code == 503
    finally:
        with inventory.owner.begin() as db:
            db.execute(text("ALTER TABLE app.movements ENABLE TRIGGER append_only"))
    assert write(inventory, batch).status_code == 200
