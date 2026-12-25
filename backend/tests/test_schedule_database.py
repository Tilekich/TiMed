"""Rules that must hold in PostgreSQL even when a caller bypasses the API."""

import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import monotonic, sleep
from uuid import UUID, uuid4

import pytest
from alembic import command
from pydantic import SecretStr
from sqlalchemy import create_engine, make_url, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.pool import NullPool

from test_inventory_api import inventory
from test_legacy_import import api
from test_legacy_schedule import Transfer, local
from test_schedule import day, intake_id, plans, purge
from timed.config import Settings, database_url
from timed.db import Database
from timed.schema_contract import SchemaContract

NEW_TABLES = ("transferred_slots", "prior_intakes", "intake_events")


def denied(session, statement, **params):
    with pytest.raises(DBAPIError) as error, session.begin_nested():
        session.execute(text(statement), params)
    return error.value.orig.sqlstate


def pending(session, api, actor=None):
    command_id = session.scalar(text("""
        INSERT INTO sync.commands(id, household_id, actor_id, request_hash, status)
        VALUES (gen_random_uuid(), :household, :actor, repeat('a', 64), 'pending') RETURNING id
    """), {"household": api.household, "actor": actor or api.profile["id"]})
    session.execute(text("SELECT sync.bind_command(:id)"), {"id": command_id})
    return command_id


def test_application_role_cannot_write_or_rewrite_history(local):
    api = local.api
    assert local.post(local.body(already_counted=["evening"])).status_code == 200
    database = api.client.app.state.database
    with database.transaction(actor_id=UUID(api.profile["id"])) as session:
        assert denied(session, "INSERT INTO app.intake_events SELECT * FROM app.intake_events") == "42501"
        for table in NEW_TABLES:
            assert denied(session, f"DELETE FROM app.{table}") == "42501"
            assert denied(session, f"UPDATE app.{table} SET household_id = household_id") == "42501"
        assert denied(session, "UPDATE app.slots SET starts_on = current_date") == "42501"
        assert session.scalar(text("SELECT count(*) FROM app.prior_intakes")) == 4
    bob = api.register(api.bob)
    with database.transaction(actor_id=UUID(bob["id"])) as session:
        for table in NEW_TABLES:
            assert session.scalar(text(f"SELECT count(*) FROM app.{table}")) == 0
    # The schema owner cannot rewrite it either outside account erasure.
    with api.owner.begin() as db:
        for table in ("transferred_slots", "prior_intakes"):
            assert denied(db, f"UPDATE app.{table} SET owner_id = owner_id") == "23514"
            assert denied(db, f"DELETE FROM app.{table}") == "23514"


def test_events_are_complete_and_versions_only_grow(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item)
    occurrence = intake_id(slot, day())
    plans.ok(plans.take(slot, day(), batch))
    plans.ok(plans.undo(slot, day(), 1))
    plans.ok(plans.take(slot, day(), batch, 2))
    with api.owner.connect() as db:
        assert db.scalar(text("SELECT version FROM app.occurrences WHERE id = :id"), {"id": occurrence}) == 3
        assert db.scalars(text("SELECT version FROM app.intake_events WHERE occurrence_id = :id ORDER BY 1"),
                          {"id": occurrence}).all() == [1, 2, 3]
        assert db.scalar(text("""
            SELECT count(DISTINCT command_id) FROM app.intake_events WHERE occurrence_id = :id
        """), {"id": occurrence}) == 3
    with api.owner.begin() as db:
        assert denied(db, "UPDATE app.intake_events SET state = 'missed'") == "23514"
        assert denied(db, "DELETE FROM app.intake_events") == "23514"
        for version in (1, 9):
            assert denied(db, "UPDATE app.occurrences SET version = :v WHERE id = :id", v=version, id=occurrence) == "23514"
        # Without a command there is nobody to attribute the change to.
        assert denied(db, "UPDATE app.occurrences SET state = 'missed' WHERE id = :id", id=occurrence) == "23514"
    # A state that contradicts the ledger cannot be committed.
    with pytest.raises(DBAPIError) as error, api.owner.begin() as db:
        pending(db, api)
        db.execute(text("UPDATE app.occurrences SET state = 'missed' WHERE id = :id"), {"id": occurrence})
    assert error.value.orig.sqlstate == "23514"
    # A stale version is refused for the application role.
    with api.client.app.state.database.transaction(actor_id=UUID(api.profile["id"])) as session:
        assert denied(session, "UPDATE app.occurrences SET state = 'missed' WHERE id = :id", id=occurrence) == "40001"
    api.check_ledger(batch, "4", 4)


def wait_for_lock(api):
    deadline = monotonic() + 10
    while monotonic() < deadline:
        with api.owner.connect() as db:
            if db.scalar(text("""
                SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')
            """)):
                return
        sleep(0.05)
    pytest.fail("The second transaction never waited")


def test_direct_concurrent_debits_and_marks_are_serialized(plans):
    api = plans.api
    _, item, batch = api.start_stock("5")
    _, slot = plans.plan(item)
    occurrence = intake_id(slot, day())
    plans.ok(plans.mark("intake.miss", slot, day()))

    def debit(db, command_id=None):
        params = {"command": command_id or pending(db, api), "household": api.household, "batch": batch, "occurrence": occurrence}
        db.execute(text("""
            INSERT INTO app.movements(household_id, batch_id, command_id, line_no, kind, delta, occurrence_id)
            VALUES (:household, :batch, :command, 1, 'take', -1, :occurrence)
        """), params)
        db.execute(text("UPDATE sync.commands SET status = 'applied' WHERE id = :command"), params)

    def second():
        with api.owner.begin() as db:
            debit(db)

    with ThreadPoolExecutor(1) as pool:
        with api.owner.begin() as db:
            command_id = pending(db, api)
            db.execute(text("UPDATE app.occurrences SET state = 'taken' WHERE id = :id"), {"id": occurrence})
            debit(db, command_id)
            task = pool.submit(second)
            wait_for_lock(api)
        with pytest.raises(DBAPIError) as error:
            task.result(timeout=20)
    assert error.value.orig.sqlstate in ("23505", "23514")
    api.check_ledger(batch, "4", 2)


def test_direct_prior_mark_and_tracked_dose_exclude_each_other(local):
    api = local.api
    assert local.post(local.body()).status_code == 200
    params = {"slot": local.slots()["20:00"], "day": day(), "household": api.household}

    def track():
        with api.owner.begin() as db:
            pending(db, api)
            db.execute(text("""
                INSERT INTO app.occurrences(household_id, slot_id, local_day, due_at, state, marked_at)
                VALUES (:household, :slot, :day, now(), 'missed', now())
            """), params)

    with ThreadPoolExecutor(1) as pool:
        with api.owner.begin() as db:
            db.execute(text("""
                INSERT INTO app.prior_intakes(id, slot_id, household_id, import_id, owner_id, local_day, local_time,
                                              quantity, origin)
                SELECT gen_random_uuid(), slot_id, household_id, import_id, owner_id, :day, '20:00', 1, 'declared'
                FROM app.transferred_slots WHERE slot_id = :slot
            """), params)
            task = pool.submit(track)
            wait_for_lock(api)
        with pytest.raises(DBAPIError) as error:
            task.result(timeout=20)
    assert error.value.orig.sqlstate == "23514"
    assert [row["origin"] for row in local.intakes()] == ["imported", "declared"]


def test_references_stay_within_one_group_import_and_owner(local):
    api = local.api
    assert local.post(local.body()).status_code == 200
    bob = api.register(api.bob)
    slot = local.slots()["20:00"]
    with api.owner.begin() as db:
        imported = db.scalar(text("SELECT id FROM app.legacy_imports"))
        known = {"slot": slot, "household": api.household, "import": imported, "owner": api.profile["id"]}
        foreign = {"slot": str(uuid4()), "household": bob["personal_household_id"], "import": str(uuid4()),
                   "owner": bob["id"]}
        for key, value in foreign.items():
            assert denied(db, """
                INSERT INTO app.prior_intakes(id, slot_id, household_id, import_id, owner_id, local_day, local_time,
                                              quantity, origin)
                VALUES (gen_random_uuid(), :slot, :household, :import, :owner, '2026-01-01', '08:00', 1, 'imported')
            """, **{**known, key: value}) == "23503", key
        # Another member's plan cannot be claimed through one's own import.
        db.execute(text("INSERT INTO app.members(household_id, account_id, role) VALUES (:h, :a, 'editor')"),
                   {"h": api.household, "a": bob["id"]})
        plan = db.scalar(text("""
            INSERT INTO app.plans(household_id, for_account, item_id, unit, dose, starts_on, zone)
            SELECT household_id, :bob, item_id, unit, dose, starts_on, zone FROM app.plans LIMIT 1 RETURNING id
        """), {"bob": bob["id"]})
        theirs = db.scalar(text("""
            INSERT INTO app.slots(household_id, plan_id, local_time) VALUES (:h, :plan, '08:00') RETURNING id
        """), {"h": api.household, "plan": plan})
        claim = "INSERT INTO app.transferred_slots(slot_id, household_id, import_id, owner_id) VALUES (:slot, :household, :import, :owner)"
        assert denied(db, claim, **{**known, "slot": theirs}) == "23514"
        assert denied(db, claim, **{**known, "slot": theirs, "owner": bob["id"]}) == "23503"
        assert denied(db, "UPDATE app.slots SET starts_on = :start, ends_on = :end WHERE id = :id",
                      start=day(2), end=day(-2), id=slot) == "23514"
        # A day is either counted before the transfer or tracked afterwards, never both.
        pending(db, api)
        morning = local.slots()["08:00"]
        track = """INSERT INTO app.occurrences(household_id, slot_id, local_day, due_at, state, marked_at)
                   VALUES (:household, :slot, :day, now(), 'missed', now())"""
        assert denied(db, track, household=api.household, slot=morning, day=day()) == "23514"
        assert denied(db, track, household=api.household, slot=morning, day=day(-1)) == "23514"
        db.execute(text(track), {"household": api.household, "slot": slot, "day": day()})
        assert denied(db, """
            INSERT INTO app.prior_intakes(id, slot_id, household_id, import_id, owner_id, local_day, local_time,
                                          quantity, origin)
            VALUES (gen_random_uuid(), :slot, :household, :import, :owner, :day, '08:00', 1, 'declared')
        """, **known, day=day()) == "23514"
        db.rollback()  # These rows were inserted only to probe the constraints.


def test_account_erasure_removes_every_kind_of_history(local):
    api = local.api
    assert local.post(local.body(already_counted=["evening"])).status_code == 200
    rest = [{"dose": "0.01", "reminders": [{"id": "empty", "time": "09:00"}]}]
    assert local.post(local.body(groups=rest)).status_code == 200
    local.ok(local.mark("intake.miss", local.slots()["09:00"], day()))
    alice = api.profile["id"]
    # The same person also marks doses in a family cabinet shared with Bob.
    api.client.app.state.legacy_cutover_origin = None
    bob = api.share_cabinet("editor")
    _, item, batch = api.start_stock("5")
    _, slot = local.plan(item)
    local.ok(local.take(slot, day(), batch))
    local.ok(local.undo(slot, day(), 1))
    local.ok(local.take(slot, day(), batch, 2))
    bob_plan, bob_slot = local.plan(item, "09:00", headers=api.bob)
    local.ok(local.take(bob_slot, day(), batch), headers=api.bob)
    with api.owner.begin() as db:
        db.execute(text("UPDATE app.members SET role = 'owner' WHERE account_id = :bob AND household_id = :h"),
                   {"bob": bob, "h": api.household})
        db.execute(text("SELECT app.erase_account(:id)"), {"id": alice})
        for table in ("transferred_slots", "prior_intakes", "legacy_imports", "legacy_history", "legacy_cutovers"):
            assert db.scalar(text(f"SELECT count(*) FROM app.{table}")) == 0, table
        assert db.scalars(text("SELECT id::text FROM app.plans")).all() == [bob_plan]
        assert db.scalars(text("SELECT occurrence_id::text FROM app.intake_events")).all() == [intake_id(bob_slot, day())]
        db.execute(text("SELECT app.erase_account(:id)"), {"id": alice})
    api.check_ledger(batch, "3", 5)
    assert [row["state"] for row in local.intakes(headers=api.bob)] == ["taken"]


def test_downgrade_is_refused_with_schedules_and_reversible_without(plans, local_postgresql):
    api = plans.api
    _, alembic, _ = local_postgresql
    _, item, batch = api.start_stock("5")
    command.downgrade(alembic, "0008_legacy_cutover")
    with api.owner.connect() as db:
        assert db.scalar(text("SELECT to_regclass('app.one_take')")) is not None
        assert db.scalar(text("SELECT to_regclass('app.intake_events')")) is None
    api.check_ledger(batch, "5", 1)
    command.upgrade(alembic, "head")
    plan, slot = plans.plan(item)
    plans.ok(plans.take(slot, day(), batch))
    # Ending or hiding a plan does not make its history disposable.
    plans.ok(api.payload("plan.end", plan, base_version=1, last_day=day()))
    with pytest.raises(RuntimeError, match="intake history must be preserved"):
        command.downgrade(alembic, "0008_legacy_cutover")
    assert plans.intakes()[0]["state"] == "taken"


def test_backup_restores_history_and_its_guards(local, monkeypatch, tmp_path, local_postgresql):
    restore, tools = os.environ.get("TIMED_TEST_RESTORE_DATABASE_URL"), os.environ.get("TIMED_TEST_PG_BIN")
    if not restore or not tools:
        pytest.skip("Set TIMED_TEST_RESTORE_DATABASE_URL and TIMED_TEST_PG_BIN for the backup test")
    api = local.api
    assert local.post(local.body()).status_code == 200
    evening = local.slots()["20:00"]
    local.ok(local.take(evening, day(), local.batch))
    target = database_url(SecretStr(restore))
    assert target.database.startswith("timed_test_") and target.database != api.owner.url.database

    def run(tool, url, *arguments):
        environment = {**os.environ, "PGPASSWORD": url.password, "PGHOST": url.host, "PGPORT": str(url.port),
                       "PGUSER": url.username, "PGDATABASE": url.database, "PGSSLMODE": "disable"}
        name = tool + (".exe" if os.name == "nt" else "")
        subprocess.run([Path(tools) / name, *arguments], env=environment, check=True, capture_output=True, timeout=60)

    archive = str(tmp_path / "synthetic.dump")
    run("pg_dump", api.owner.url, "-Fc", "-f", archive)
    copy = create_engine(target, poolclass=NullPool, hide_parameters=True)

    def forget_versions():
        # Another restore test leaves this table behind; pg_restore needs a truly empty database.
        with copy.begin() as db:
            if db.scalar(text("SELECT to_regclass('public.alembic_version')")):
                assert not db.scalar(text("SELECT count(*) FROM public.alembic_version"))
                db.execute(text("DROP TABLE public.alembic_version"))

    forget_versions()
    try:
        run("pg_restore", target, "-d", target.database, "--exit-on-error", "--single-transaction", "--no-owner", archive)
        with api.owner.connect() as original, copy.connect() as restored:
            for table in (*NEW_TABLES, "plans", "slots", "occurrences", "movements", "batches"):
                query = text(f"SELECT to_jsonb(t) AS row FROM app.{table} t ORDER BY to_jsonb(t)::text")
                rows = original.scalars(query).all()
                assert rows and rows == restored.scalars(query).all(), table
        # The server recognises the restored schema as the one it was tested with.
        login = make_url(os.environ["TIMED_TEST_DATABASE_URL"]).set(database=target.database)
        restored_app = Database(Settings(database_url=login.render_as_string(hide_password=False)))
        try:
            with restored_app.transaction() as session:
                assert SchemaContract().holds(session, fresh=True)
        finally:
            restored_app.close()
        verify = str(Path(__file__).resolve().parents[2] / "database/verify_data.sql")
        run("psql", target, "-X", "-v", "ON_ERROR_STOP=1", "-f", verify)
        with copy.begin() as db:
            assert denied(db, "DELETE FROM app.intake_events") == "23514"
            pending(db, api)
            assert denied(db, "UPDATE app.occurrences SET version = 9") == "23514"
    finally:
        purge(copy)
        with copy.begin() as db:
            db.execute(text("DELETE FROM app.legacy_cutovers; DELETE FROM app.legacy_history; DELETE FROM app.legacy_imports"))
        _, alembic, _ = local_postgresql
        with monkeypatch.context() as env:
            env.setenv("TIMED_MIGRATION_DATABASE_URL", restore)
            command.downgrade(alembic, "base")
        forget_versions()
        copy.dispose()
