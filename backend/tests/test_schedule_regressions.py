"""One test per defect found by the independent review of stage 6.1."""

from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic import command
from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from test_inventory_api import inventory
from test_legacy_import import api
from test_legacy_schedule import local
from test_schedule import ZONE, day, intake_id, plans
from timed.config import Settings

VERIFY_DATA = Path(__file__).resolve().parents[2] / "database/verify_data.sql"
MARK = """INSERT INTO app.occurrences(household_id, slot_id, local_day, due_at, state, marked_at)
          VALUES (:household, :slot, :day, now(), 'missed', now())"""


def add_command(session, api):
    return session.scalar(text("""
        INSERT INTO sync.commands(id, household_id, actor_id, request_hash, status)
        VALUES (gen_random_uuid(), :household, :actor, repeat('a', 64), 'pending') RETURNING id
    """), {"household": api.household, "actor": api.profile["id"]})


def bind(session, command_id):
    session.execute(text("SELECT set_config('timed.command', concat(pg_current_xact_id(), ':', CAST(:id AS uuid)), true)"),
                    {"id": command_id})


def settle(session, command_id, status="applied"):
    session.execute(text("UPDATE sync.commands SET status = :status WHERE id = :id"), {"id": command_id, "status": status})


def debit(local, quantity="0.02"):
    batch = local.api.batch(local.batch)
    local.api.apply("stock.debit", local.batch, base_version=batch["version"], quantity=quantity)


# P1-1

def test_transfer_requires_acknowledging_debits_made_by_hand_on_the_server(local):
    debit(local)
    refused = local.post(local.body())
    assert (refused.status_code, refused.json()) == (409, {"detail": "manual_debits_changed"})
    seen, = local.post({"plan": local.source, "zone": ZONE}, "/status").json()["debits"]
    assert (seen["med_id"], seen["quantity"]) == ("first", "0.02")
    # The user states that the evening dose is the one already taken from the stock.
    assert local.post(local.body(already_counted=["evening"], debits=[seen["id"]])).status_code == 200
    local.refuse(local.take(local.slots()["20:00"], day(), local.batch), 409, "already_counted")
    local.api.check_ledger(local.batch, "0.103456", 2)


def test_debit_made_after_the_form_was_opened_is_not_overlooked(local):
    debit(local)
    seen = local.post({"plan": local.source, "zone": ZONE}, "/status").json()["debits"]
    debit(local)
    body = local.body(debits=[row["id"] for row in seen])
    assert local.post(body).json() == {"detail": "manual_debits_changed"}
    assert local.plans() == []
    # Debits of a medicine that is not being transferred are irrelevant.
    other = [{"dose": "1", "reminders": [{"id": "empty", "time": "08:00"}]}]
    assert local.post(local.body(groups=other)).status_code == 200


def test_plan_reports_stock_debited_by_hand_today(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    plans.plan(item)
    assert plans.plans()[0]["debited_today"] == "0"
    api.apply("stock.debit", batch, base_version=2, quantity="1.5")
    assert plans.plans()[0]["debited_today"] == "1.5"


# P2-1

def test_plan_says_how_early_it_can_end_on_the_day_of_the_transfer(local):
    api = local.api
    assert local.post(local.body()).status_code == 200
    plan, = local.plans()
    evening = next(slot for slot in plan["slots"] if slot["local_time"] == "20:00")
    # Only marks from earlier days exist for the evening, yet the time cannot disappear.
    assert (plan["earliest_end"], evening["earliest_end"]) == (day(), day())
    local.refuse(api.payload("slot.end", evening["id"], base_version=1, last_day=day(-1)), 409, "plan_has_marks")
    local.ok(api.payload("slot.end", evening["id"], base_version=1, last_day=evening["earliest_end"]))
    ending = {"last_day": plan["earliest_end"]}
    local.refuse(api.payload("plan.end", plan["id"], base_version=1, **ending), 409, "stale_version")
    local.ok(api.payload("plan.end", plan["id"], base_version=local.plans()[0]["version"], **ending))
    assert [row["local_day"] for row in local.intakes(day(-1), day())].count(day(-1)) == 1


def test_only_a_plan_without_any_trace_can_be_removed(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item, starts_on=day())
    assert plans.plans()[0]["earliest_end"] is None
    plans.ok(plans.take(slot, day(), batch))
    plans.ok(plans.undo(slot, day(), 1))
    assert plans.plans()[0]["earliest_end"] == day()


# P2-2

def test_events_belong_to_the_command_that_made_them(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item)
    with api.client.app.state.database.transaction(actor_id=UUID(api.profile["id"])) as session:
        add_command(session, api)  # Left behind by an interrupted script.
    sent = [plans.take(slot, day(), batch), plans.undo(slot, day(), 1), plans.mark("intake.miss", slot, day(), 2)]
    for body in sent:
        plans.ok(body)
    with api.owner.connect() as db:
        assert db.scalars(text("SELECT command_id::text FROM app.intake_events ORDER BY version")).all() == [
            body["command_id"] for body in sent]


def test_event_needs_the_exact_command_and_its_success(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item)
    params = {"household": api.household, "slot": slot, "day": day()}

    def refused(change):
        with pytest.raises(DBAPIError) as error, api.owner.begin() as db:
            change(db)
        assert error.value.orig.sqlstate == "23514"

    def unbound(db):
        add_command(db, api), add_command(db, api)
        db.execute(text(MARK), params)

    def bound_then(status):
        def change(db):
            command_id = add_command(db, api)
            bind(db, command_id)
            db.execute(text(MARK), params)
            if status:
                settle(db, command_id, status)
        return change

    def debited_by_another(db):
        mark, move = add_command(db, api), add_command(db, api)
        bind(db, mark)
        occurrence = db.scalar(text(MARK.replace("'missed'", "'taken'") + " RETURNING id"), params)
        db.execute(text("""
            INSERT INTO app.movements(household_id, batch_id, command_id, line_no, kind, delta, occurrence_id)
            VALUES (:household, :batch, :command, 1, 'take', -1, :occurrence)
        """), {**params, "batch": batch, "command": move, "occurrence": occurrence})
        settle(db, mark), settle(db, move)

    for change in (unbound, bound_then(None), bound_then("rejected"), debited_by_another):
        refused(change)
    with api.owner.begin() as db:
        bound_then("applied")(db)
    api.check_ledger(batch, "5", 1)


# P2-3

def test_erasing_a_command_or_intake_never_scans_the_history_of_others(plans):
    """Deleting a referenced row looks for references, so each such key needs a usable index."""
    with plans.api.owner.connect() as db:
        missing = db.scalars(text("""
            SELECT c.conrelid::regclass || ' ' || pg_get_constraintdef(c.oid) FROM pg_constraint c
            WHERE c.contype = 'f' AND c.connamespace = 'app'::regnamespace
              AND c.confrelid IN ('sync.commands'::regclass, 'app.occurrences'::regclass, 'app.slots'::regclass,
                                  'app.plans'::regclass, 'app.transferred_slots'::regclass, 'app.legacy_imports'::regclass)
              AND NOT EXISTS (SELECT FROM pg_index i JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = i.indkey[0]
                  WHERE i.indrelid = c.conrelid AND a.attname <> 'household_id' AND i.indkey[0] = ANY(c.conkey)
                    AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) = format('(%I IS NOT NULL)', a.attname)))
              AND NOT EXISTS (SELECT FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indpred IS NULL
                  AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey)
            ORDER BY 1
        """)).all()
    assert missing == []


# P2-4

def test_only_three_modes_exist_and_off_is_the_default(monkeypatch):
    monkeypatch.setenv("TIMED_DATABASE_URL", "postgresql+psycopg://a:b@127.0.0.1:1/x?sslmode=disable")
    monkeypatch.delenv("TIMED_SCHEDULE_MODE", raising=False)
    assert Settings(_env_file=None).schedule_mode == "off"
    for mode in ("off", "read_only", "on"):
        monkeypatch.setenv("TIMED_SCHEDULE_MODE", mode)
        assert Settings(_env_file=None).schedule_mode == mode
    for value in ("", "true", "1", "ON", "readonly", "read-only", " on"):
        monkeypatch.setenv("TIMED_SCHEDULE_MODE", value)
        with pytest.raises(ValidationError):
            Settings(_env_file=None)


def test_read_only_shows_everything_and_records_nothing(plans):
    api = plans.api
    _, item, batch = api.start_stock("9")
    plan, slot = plans.plan(item)
    taken = plans.take(slot, day(), batch)
    plans.ok(taken)

    def counts():
        with api.owner.connect() as db:
            return [db.scalar(text(f"SELECT count(*) FROM {table}")) for table in (
                "sync.commands", "sync.conflicts", "sync.changes", "app.plans", "app.slots", "app.occurrences",
                "app.intake_events", "app.movements")]

    before = counts()
    api.client.app.state.schedule_mode = "read_only"
    shown = api.get("/plans").json()
    assert shown["mode"] == "read_only" and shown["items"][0]["editable"] is False
    assert [(row["state"], row["editable"]) for row in plans.intakes()] == [("taken", False)]
    assert len(plans.events(slot, day())) == 1
    for body in [
        api.payload("plan.create", item_id=item, dose="1", starts_on=day(), zone=ZONE,
                    slots=[{"id": str(uuid4()), "local_time": "10:00"}]),
        api.payload("plan.end", plan, base_version=1, last_day=day()),
        api.payload("plan.share", plan, base_version=1, visibility="family"),
        api.payload("slot.add", plan_id=plan, local_time="11:00", starts_on=day(1)),
        api.payload("slot.end", slot, base_version=1, last_day=day()),
        api.payload("slot.remind", slot, base_version=1, remind_before_min=5),
        plans.take(slot, day(-1), batch), plans.mark("intake.miss", slot, day(-1)), plans.undo(slot, day(), 1),
    ]:
        plans.refuse(body, 409, "schedule_read_only")
    assert counts() == before
    # The outcome of an earlier command is still available and nothing is applied while asking.
    url = f"/v1/households/{api.household}/commands?resolve_only=true"
    assert api.client.post(url, headers=api.alice, json=taken).json()["status"] == "applied"
    lost = plans.take(slot, day(-1), batch)
    assert api.client.post(url, headers=api.alice, json=lost).json()["reason"] == "command_not_applied"
    api.check_ledger(batch, "8", 2)
    api.apply("stock.debit", batch, base_version=3, quantity="1")
    api.client.app.state.schedule_mode = "on"
    plans.refuse(lost, 409, "command_not_applied")
    plans.ok(plans.undo(slot, day(), 1))


# P2-5 and P3-4

@pytest.mark.parametrize("mode", ["off", "read_only"])
def test_transfer_result_is_available_while_writing_is_disabled(local, mode):
    body = local.body()
    receipt = local.post(body)
    assert receipt.status_code == 200
    local.api.client.app.state.schedule_mode = mode
    assert local.moved() == ["morning", "evening"]
    assert local.post(body).json() == receipt.json()
    rest = local.body(groups=[{"dose": "1", "reminders": [{"id": "empty", "time": "08:00"}]}])
    refused = local.post(rest)
    assert (refused.status_code, refused.json()["detail"]) == (
        (404, "schedule_unavailable") if mode == "off" else (409, "schedule_read_only"))
    assert local.moved() == ["morning", "evening"]


def test_abandoned_transfer_cannot_apply_after_another_choice(local):
    def groups(name, time):
        return [{"dose": "0.02", "reminders": [{"id": name, "time": time}]}]

    delayed = local.body(groups=groups("morning", "08:00"))
    local.api.client.app.state.schedule_mode = "off"  # Settling must not depend on the mode.
    retired = local.post({"command_id": delayed["command_id"]}, "/resolve")
    assert retired.json() == {"command_id": delayed["command_id"], "status": "not_applied"}
    local.api.client.app.state.schedule_mode = "on"
    chosen = local.body(groups=groups("evening", "20:00"))
    assert local.post(chosen).status_code == 200
    late = local.post(delayed)
    assert (late.status_code, late.json()) == (409, {"detail": "command_not_applied"})
    assert local.moved() == ["evening"]
    for body, status in ((chosen, "applied"), (delayed, "not_applied")):
        assert local.post({"command_id": body["command_id"]}, "/resolve").json()["status"] == status
    other = {**local.api.alice, "X-Timed-Cutover-Browser": str(uuid4())}
    assert local.post({"command_id": str(uuid4())}, "/resolve", headers=other).status_code == 409


# P2-6

def test_moving_a_time_after_the_dose_does_not_offer_a_second_one(plans):
    api = plans.api
    _, item, batch = api.start_stock("30")
    plan, slot = plans.plan(item)
    add = {"plan_id": plan, "local_time": "09:00"}
    plans.ok(plans.take(slot, day(), batch))
    plans.refuse(api.payload("slot.add", starts_on=day(), **add), 409, "dose_marked_today")
    plans.ok(api.payload("slot.add", starts_on=day(1), **add))
    plans.ok(api.payload("slot.end", slot, base_version=1, last_day=day()))
    assert [(row["local_time"], row["state"]) for row in plans.intakes()] == [("08:00", "taken")]
    assert [row["local_time"] for row in plans.intakes(day(1))] == ["09:00"]
    # Ending the plan and creating a new one is the same change made differently.
    plans.refuse(api.payload("plan.end", plan, base_version=1, last_day=day()), 409, "stale_version")
    plans.ok(api.payload("plan.end", plan, base_version=plans.plans()[0]["version"], last_day=day()))
    fresh = {"item_id": item, "dose": "1", "starts_on": day(), "zone": ZONE}
    slots = [{"id": str(uuid4()), "local_time": "10:00"}]
    plans.refuse(api.payload("plan.create", **fresh, slots=slots), 409, "dose_marked_today")
    # A deliberate additional dose stays possible, but only as an explicit statement.
    plans.ok(api.payload("plan.create", **fresh, slots=slots, additional_dose=True))
    api.check_ledger(batch, "29", 2)


# P3-7 and P3-8

def test_latest_events_come_first_and_older_ones_stay_reachable(plans):
    api = plans.api
    _, item, _ = api.start_stock("5")
    _, slot = plans.plan(item)
    for version in range(0, 204, 2):
        plans.ok(plans.mark("intake.miss", slot, day(), version))
        plans.ok(plans.undo(slot, day(), version + 1))
    path = f"/intakes/{intake_id(slot, day())}/events"
    page = api.get(path).json()
    assert [page["items"][0]["version"], page["items"][-1]["version"], page["next_before"]] == [204, 5, 5]
    rest = api.get(path, before=page["next_before"]).json()
    assert [row["version"] for row in rest["items"]] == [4, 3, 2, 1] and rest["next_before"] is None


def test_undone_mark_outside_a_shortened_plan_keeps_its_history_visible(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    plan, slot = plans.plan(item)
    plans.ok(plans.take(slot, day(-1), batch))
    plans.ok(plans.undo(slot, day(-1), 1))
    plans.ok(api.payload("plan.end", plan, base_version=1, last_day=day(-2)))
    row, = plans.intakes(day(-1))
    assert (row["id"], row["version"], row["in_plan"], row["editable"]) == (intake_id(slot, day(-1)), 2, False, False)
    assert len(plans.events(slot, day(-1))) == 2
    assert plans.intakes(day(-2))[0]["in_plan"] is True


# P3-9 and P3-10

def test_filled_database_is_verified_without_changing_it(local):
    api = local.api
    assert local.post(local.body()).status_code == 200
    evening = local.slots()["20:00"]
    for body in (local.take(evening, day(), local.batch), local.undo(evening, day(), 1),
                 local.take(evening, day(), local.batch, 2)):
        local.ok(body)
    script = VERIFY_DATA.read_text(encoding="utf-8")

    def verify():
        connection = api.owner.raw_connection()
        try:
            connection.driver_connection.autocommit = True
            connection.driver_connection.execute(script)
        finally:
            connection.driver_connection.rollback()
            connection.close()

    def corrupt(table, statement, broken):
        with api.owner.begin() as db:
            db.execute(text(f"ALTER TABLE {table} DISABLE TRIGGER USER"))
            db.execute(text(statement))
        try:
            with pytest.raises(Exception, match=broken):
                verify()
        finally:
            with api.owner.begin() as db:
                db.execute(text(statement.replace("+ 1", "- 1").replace("'rejected'", "'applied'")))
                db.execute(text(f"ALTER TABLE {table} ENABLE TRIGGER USER"))

    verify()
    corrupt("app.batches", "UPDATE app.batches SET balance = balance + 1", "balance")
    corrupt("app.occurrences", "UPDATE app.occurrences SET version = version + 1", "history")
    corrupt("sync.commands", "UPDATE sync.commands SET status = 'rejected'", "command")
    with api.owner.begin() as db:
        stray = add_command(db, api)
    with pytest.raises(Exception, match="pending"):
        verify()
    with api.owner.begin() as db:
        settle(db, stray, "rejected")
    verify()


def test_migration_stops_while_a_command_is_unfinished(plans, local_postgresql):
    api = plans.api
    _, alembic, _ = local_postgresql
    command.downgrade(alembic, "0008_legacy_cutover")
    with api.owner.begin() as db:
        stray = add_command(db, api)
    try:
        with pytest.raises(RuntimeError, match="unfinished"):
            command.upgrade(alembic, "head")
    finally:
        with api.owner.begin() as db:
            settle(db, stray, "rejected")
        command.upgrade(alembic, "head")
