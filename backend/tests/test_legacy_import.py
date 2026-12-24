from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier
from time import monotonic, sleep
from uuid import UUID

import pytest
from sqlalchemy import text

from test_inventory_api import inventory
from timed import legacy_import


@pytest.fixture
def api(inventory):
    inventory.client.app.state.legacy_import_enabled = True
    inventory.client.app.state.legacy_archive_retention_days = 7
    return inventory


def endpoint(api, suffix=""):
    return f"/v1/households/{api.household}/cabinets/{api.cabinet}/legacy-import{suffix}"


def fixture_plan():
    return {
        "version": 1, "source": "timed.mvp.v2", "profile_id": "synthetic-profile", "source_sha256": "a" * 64,
        "places": [{"id": "drawer", "name": "Synthetic drawer"}],
        "batches": [
            {"id": "first", "name": "Synthetic medicine", "place_id": "drawer", "qty": "0.123456",
             "unit": "мл", "expiry": {"precision": "month", "value": "2032-02"}, "barcode": "00000001"},
            {"id": "second", "name": "Synthetic medicine", "place_id": "drawer", "qty": "0",
             "unit": "таб.", "expiry": None, "barcode": "00000001"},
        ],
        "reminders": [{"id": "schedule", "med_id": "first"}],
        "purchases": [{"id": "buy", "date": "2020-01-01", "med_id": "first", "name": "Synthetic medicine",
                       "qty": "300", "unit": "мл", "kind": "purchase"}],
        "intakes": [{"id": "taken", "med_id": "first", "rem_id": "schedule", "date": "2020-01-02",
                     "time": "08:05", "qty": "2"}],
        "barcodes": [{"barcode": "00000001", "name": "Synthetic medicine", "unit": "мл"}],
        "fiscal_receipts": ["b" * 64],
    }


def prepare(api, plan=None):
    return api.client.post(endpoint(api, "/preview"), headers=api.alice, json=plan or fixture_plan())


def approve(api, plan=None):
    result = prepare(api, plan)
    assert result.status_code == 200, result.text
    return {"confirmation": result.json()["confirmation"], "plan": plan or fixture_plan()}


def send(api, plan, headers=None):
    return api.client.post(endpoint(api), headers=api.alice if headers is None else headers, json=plan)


def test_openings_and_history_are_separate_even_after_retry_and_deletion(api):
    submission = approve(api)
    alternate = approve(api)
    assert api.cabinet_get("/places").json()["items"] == []
    assert send(api, submission).status_code == 200  # Deliberately discard the receipt.
    receipt = api.client.get(endpoint(api), headers=api.alice).json()
    assert send(api, submission).json() == receipt
    assert send(api, alternate).json()["detail"] == "already_imported"
    assert receipt["summary"]["totals"] == {"мл": "0.123456", "таб.": "0"}
    assert receipt["summary"]["archive"] == {"purchases": 1, "intakes": 1, "barcodes": 1, "fiscal_receipts": 1}
    batches = {entry["unit"]: entry for entry in api.cabinet_get("/batches").json()["items"]}
    assert len(batches) == 2
    assert batches["legacy_ml"]["expires_on"] == "2032-02-29"
    assert batches["legacy_ml"]["expiry_precision"] == "month"
    assert batches["legacy_tablet"]["expires_on"] is None
    api.check_ledger(batches["legacy_ml"]["id"], "0.123456", 1)
    api.check_ledger(batches["legacy_tablet"]["id"], "0", 0)
    bob = api.register(api.bob)
    assert api.client.get(endpoint(api, "/history"), headers=api.bob).status_code == 404
    assert api.client.delete(endpoint(api, "/history"), headers=api.bob).status_code == 404
    with api.client.app.state.database.transaction(actor_id=UUID(bob["id"])) as db:
        assert db.scalar(text("SELECT count(*) FROM app.legacy_history")) == 0
        assert db.scalar(text("SELECT count(*) FROM app.legacy_imports")) == 0
    archive = api.client.get(endpoint(api, "/history"), headers=api.alice)
    assert archive.status_code == 200 and archive.json()["history"]["purchases"][0]["qty"] == "300"
    assert api.client.delete(endpoint(api, "/history"), headers=api.alice).status_code == 204
    assert api.client.get(endpoint(api, "/history"), headers=api.alice).status_code == 404
    assert send(api, submission).json() == receipt
    assert api.client.get(endpoint(api, "/history"), headers=api.alice).status_code == 404


def test_strict_input_size_and_plan_binding(api):
    path = endpoint(api, "/preview")
    for raw in [b"not JSON", b'{"version":1,"version":1}', b"\xff"]:
        response = api.client.post(path, headers={**api.alice, "Content-Type": "application/json"}, content=raw)
        assert response.status_code == 422 and response.json() == {"detail": "invalid_plan"}
    assert api.client.post(path, headers={**api.alice, "Content-Type": "application/json"},
                           content=b"x" * (legacy_import.MAX_BYTES + 1)).status_code == 413
    for field, value in [("qty", "0.1234567"), ("place_id", "missing"), ("unit", "unknown"),
                         ("expiry", {"precision": "day", "value": "2031-02-29"}), ("token", "synthetic-marker")]:
        plan = fixture_plan()
        plan["batches"][0][field] = value
        response = prepare(api, plan)
        assert response.status_code == 422 and response.json() == {"detail": "invalid_plan"}
    submission = approve(api)
    for field, value in [("profile_id", "other"), ("source", "timed.mvp.v2.backup"), ("source_sha256", "c" * 64)]:
        changed = deepcopy(submission)
        changed["plan"][field] = value
        assert send(api, changed).json()["detail"] == "confirmation_changed"
    changed = deepcopy(submission)
    changed["plan"]["batches"][0]["qty"] = "2"
    assert send(api, changed).json()["detail"] == "confirmation_changed"
    assert api.cabinet_get("/batches").json()["items"] == []


def test_another_account_and_revoked_session_cannot_confirm(api):
    submission = approve(api)
    bob = api.register(api.bob)
    assert send(api, submission, api.bob).status_code == 404
    cabinet = api.get("/cabinets", headers=api.bob, household=bob["personal_household_id"]).json()["items"][0]["id"]
    assert api.client.post(f"/v1/households/{bob['personal_household_id']}/cabinets/{cabinet}/legacy-import",
                           headers=api.bob, json=submission).json()["detail"] == "confirmation_changed"
    assert api.client.post("/v1/auth/logout", headers=api.alice).status_code == 204
    assert send(api, submission).status_code == 401


def test_rollback_after_inventory_writes(api, monkeypatch):
    submission = approve(api)
    original = legacy_import.apply_plan

    def interrupt(*args):
        original(*args)
        raise legacy_import.fail(503, "synthetic_interruption")

    with monkeypatch.context() as patch:
        patch.setattr(legacy_import, "apply_plan", interrupt)
        assert send(api, submission).status_code == 503
    for path in ["/places", "/items", "/batches"]:
        assert api.cabinet_get(path).json()["items"] == []
    assert api.client.get(endpoint(api, "/history"), headers=api.alice).status_code == 404
    assert send(api, submission).status_code == 200


def test_concurrent_imports_only_commit_once(api):
    submissions = [approve(api), approve(api)]
    barrier = Barrier(2)

    def race(submission):
        barrier.wait(timeout=10)
        return send(api, submission)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(race, submissions))
    assert sorted(result.status_code for result in results) == [200, 409]
    assert len(api.cabinet_get("/batches").json()["items"]) == 2


def test_concurrent_stock_creation_cannot_merge_with_import(api):
    submission = approve(api)
    barrier = Barrier(2)

    def import_rows():
        barrier.wait(timeout=10)
        return send(api, submission)

    def create_stock():
        barrier.wait(timeout=10)
        return api.send(api.payload("place.create", name="Synthetic concurrent shelf"))

    with ThreadPoolExecutor(2) as pool:
        imported, place = pool.submit(import_rows), pool.submit(create_stock)
        result = imported.result()
        assert place.result().status_code == 200
    assert result.status_code in (200, 409)
    if result.status_code == 409:
        assert result.json()["detail"] == "cabinet_not_empty"
        assert api.cabinet_get("/batches").json()["items"] == []
    else:
        assert len(api.cabinet_get("/batches").json()["items"]) == 2


def test_archive_requires_retention_and_expired_history_can_be_purged(api):
    api.client.app.state.legacy_archive_retention_days = None
    assert prepare(api).json()["detail"] == "archive_policy_required"
    api.client.app.state.legacy_archive_retention_days = 7
    submission = approve(api)
    assert send(api, submission).status_code == 200
    with api.owner.begin() as connection:
        connection.execute(text("UPDATE app.legacy_history SET expires_at = now() - interval '1 second'"))
    assert api.client.get(endpoint(api, "/history"), headers=api.alice).status_code == 404
    with api.owner.begin() as connection:
        assert connection.scalar(text("SELECT app.purge_expired_legacy_history()")) == 1
    assert send(api, submission).status_code == 200


def test_archive_can_be_deleted_after_new_imports_are_disabled(api):
    submission = approve(api)
    assert send(api, submission).status_code == 200
    api.client.app.state.legacy_import_enabled = False
    assert prepare(api).status_code == 404
    assert api.client.get(endpoint(api, "/history"), headers=api.alice).status_code == 200
    assert api.client.delete(endpoint(api, "/history"), headers=api.alice).status_code == 204
    assert api.client.get(endpoint(api, "/history"), headers=api.alice).status_code == 404


def test_revocation_while_confirm_waits_on_the_inventory_lock(api):
    submission = approve(api)
    with ThreadPoolExecutor(1) as pool:
        with api.owner.begin() as lock:
            blocker = lock.scalar(text("SELECT pg_backend_pid()"))
            lock.execute(text("SELECT id FROM app.households WHERE id=:id FOR UPDATE"), {"id": api.household})
            future = pool.submit(send, api, submission)
            with api.owner.connect() as observe:
                deadline = monotonic() + 5
                while not observe.scalar(text("""
                    SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND :pid = ANY(pg_blocking_pids(pid)))
                """), {"pid": blocker}):
                    assert monotonic() < deadline
                    sleep(0.02)
            assert api.client.post("/v1/auth/logout", headers=api.alice).status_code == 204
        assert future.result(timeout=10).status_code == 401
    with api.owner.connect() as db:
        assert db.scalar(text("SELECT count(*) FROM app.legacy_imports")) == 0
        assert db.scalar(text("SELECT count(*) FROM app.batches WHERE household_id=:id"), {"id": api.household}) == 0


def test_plan_prepared_before_an_inventory_write_is_invalid(api):
    submission = approve(api)
    api.start_stock()
    assert send(api, submission).json()["detail"] == "cabinet_not_empty"
    assert len(api.cabinet_get("/batches").json()["items"]) == 1


def test_target_changed_and_returned_to_empty_still_needs_a_new_plan(api):
    submission = approve(api)
    place = api.apply("place.create", name="Synthetic transient shelf")
    api.apply("place.delete", place, base_version=1)
    assert api.cabinet_get("/places").json()["items"] == []
    assert send(api, submission).json()["detail"] == "confirmation_changed"
    assert send(api, approve(api)).status_code == 200


def test_archive_insert_failure_rolls_back_receipt_and_movements(api):
    submission = approve(api)
    with api.owner.begin() as db:
        db.execute(text("ALTER TABLE app.legacy_history ADD CONSTRAINT test_archive_failure CHECK (false)"))
    assert send(api, submission).status_code == 503
    with api.owner.begin() as db:
        assert db.scalar(text("SELECT count(*) FROM app.legacy_imports")) == 0
        assert db.scalar(text("SELECT count(*) FROM app.movements WHERE household_id=:id"), {"id": api.household}) == 0
        db.execute(text("ALTER TABLE app.legacy_history DROP CONSTRAINT test_archive_failure"))
    assert api.cabinet_get("/places").json()["items"] == []
    assert send(api, submission).status_code == 200
