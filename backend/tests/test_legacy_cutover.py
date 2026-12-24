from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from alembic import command
from sqlalchemy import text

from test_authentication import ORIGIN, _start_callback
from test_inventory_api import inventory
from test_legacy_import import api, approve, fixture_plan, send


def path(api, suffix=""):
    return f"/v1/households/{api.household}/cabinets/{api.cabinet}/legacy-cutover{suffix}"


def enable(api):
    api.client.app.state.legacy_cutover_origin = ORIGIN


def import_stock(api):
    prepared = approve(api)
    assert send(api, prepared).status_code == 200
    return prepared["plan"]


def review(api, plan, browser, headers=None):
    return api.client.post(path(api, "/review"), headers=headers or {**api.alice, "Origin": ORIGIN},
                           json={"plan": plan, "browser_id": browser})


def activate(api, token, headers=None):
    return api.client.post(path(api), headers=headers or {**api.alice, "Origin": ORIGIN}, json={"review": token})


def test_exact_cutover_latest_movement_and_replay(api):
    plan = import_stock(api)
    batches = {row["unit"]: row for row in api.cabinet_get("/batches").json()["items"]}
    batch = batches["legacy_ml"]["id"]
    api.apply("stock.credit", batch, base_version=2, quantity="0.5")
    enable(api)
    browser = str(uuid4())
    result = review(api, plan, browser)
    assert result.status_code == 200, result.text
    report = result.json()
    assert report["issues"] == []
    assert report["later"] == [{"index": 1, "count": 1, "opening": "0.123456", "delta": "0.5", "balance": "0.623456"}]
    assert report["history_available"]
    assert report["summary"]["reminders_left_local"] == 1
    token = report["review"]
    assert api.client.get(path(api), headers=api.alice).json()["state"] == "required"
    assert activate(api, token).json()["state"] == "active"  # Simulate discarding acknowledgement.
    assert activate(api, token).json()["state"] == "active"
    assert api.client.get(path(api), headers=api.alice).json()["state"] == "read_only"
    headers = {**api.alice, "Origin": ORIGIN, "X-Timed-Cutover-Browser": browser}
    assert api.client.get(path(api), headers=headers).json()["state"] == "active"
    credit = api.payload("stock.credit", batch, base_version=3, quantity="0.25")
    assert api.send(credit).json()["reason"] == "legacy_cutover_required"
    assert api.send(credit, headers=headers).status_code == 200
    assert api.send(credit, headers=headers).status_code == 200
    api.check_ledger(batch, "0.873456", 3)
    api.check_ledger(batches["legacy_tablet"]["id"], "0", 0)


def test_row_mismatch_with_equal_totals_and_changed_source(api):
    plan = import_stock(api)
    batch = next(row for row in api.cabinet_get("/batches").json()["items"] if row["unit"] == "legacy_ml")
    api.apply("batch.update", batch["id"], base_version=batch["version"],
              expiry={"precision": "day", "value": batch["expires_on"]})
    enable(api)
    browser = str(uuid4())
    result = review(api, plan, browser).json()
    assert result["summary"]["totals"] == {"мл": "0.123456", "таб.": "0"}
    assert result["review"] is None
    assert {issue["field"] for issue in result["issues"]} == {"expiry_precision", "expiry_origin"}
    changed = {**plan, "source_sha256": "c" * 64}
    assert review(api, changed, browser).json()["detail"] == "cutover_plan_changed"
    assert review(api, {**plan, "profile_id": "other"}, browser).json()["detail"] == "cutover_plan_changed"


def test_ordinary_write_and_simultaneous_activations(api):
    plan = import_stock(api)
    enable(api)
    tokens = [review(api, plan, str(uuid4())).json()["review"] for _ in range(2)]
    barrier = Barrier(3)

    def switch(token):
        barrier.wait(timeout=10)
        return activate(api, token).status_code

    def old_writer():
        barrier.wait(timeout=10)
        return api.send(api.payload("place.create", name="Synthetic stale client")).status_code

    with ThreadPoolExecutor(3) as pool:
        all_results = [pool.submit(switch, token) for token in tokens] + [pool.submit(old_writer)]
        assert sorted(result.result(timeout=15) for result in all_results) == [200, 409, 409]
    assert len(api.cabinet_get("/places").json()["items"]) == 1


def test_cutover_rechecks_origin_stock_cursor_and_revocation(api):
    plan = import_stock(api)
    browser = str(uuid4())
    assert review(api, plan, browser).json()["detail"] == "unmanaged_cutover_origin"
    enable(api)
    token = review(api, plan, browser).json()["review"]
    bob = api.register(api.bob)
    assert bob["id"] != api.profile["id"]
    assert activate(api, token, {**api.bob, "Origin": ORIGIN}).status_code == 404
    assert activate(api, token, {**api.alice, "Origin": "https://unmanaged.example.invalid"}).status_code == 409
    api.client.app.state.legacy_cutover_origin = None
    batch = next(row for row in api.cabinet_get("/batches").json()["items"] if row["unit"] == "legacy_ml")
    api.apply("stock.credit", batch["id"], base_version=batch["version"], quantity="1")
    enable(api)
    assert activate(api, token).json()["detail"] == "cutover_review_changed"
    token = review(api, plan, browser).json()["review"]
    assert api.client.post("/v1/auth/logout", headers=api.alice).status_code == 204
    assert activate(api, token).status_code == 401


def test_cutover_gate_survives_config_removal_and_protects_downgrade(api, local_postgresql):
    plan = import_stock(api)
    enable(api)
    browser = str(uuid4())
    token = review(api, plan, browser).json()["review"]
    assert activate(api, token).status_code == 200
    api.client.app.state.legacy_cutover_origin = None
    headers = {**api.alice, "Origin": ORIGIN, "X-Timed-Cutover-Browser": browser}
    assert api.client.get(path(api), headers=headers).json()["state"] == "read_only"
    assert api.send(api.payload("place.create", name="Synthetic shelf"), headers=headers).status_code == 409
    _, config, _ = local_postgresql
    with pytest.raises(RuntimeError, match="Cannot downgrade activated cutovers"):
        command.downgrade(config, "0007_legacy_import")
    assert len(api.cabinet_get("/batches").json()["items"]) == 2
    with api.owner.begin() as session:
        session.execute(text("SELECT app.erase_account(:id)"), {"id": api.profile["id"]})
        assert session.scalar(text("SELECT count(*) FROM app.legacy_cutovers")) == 0


def test_pending_commands_can_be_resolved_without_applying_stock(api):
    plan = import_stock(api)
    batch = api.cabinet_get("/batches").json()["items"][0]
    committed = api.payload("place.create", name="Synthetic pre-cutover place")
    assert api.send(committed).status_code == 200
    sent = api.payload("stock.credit", batch["id"], base_version=batch["version"], quantity="1")
    enable(api)
    url = f"/v1/households/{api.household}/commands?resolve_only=true"
    assert api.client.post(url, headers=api.alice, json=committed).json()["status"] == "applied"
    cancel = api.client.post(url, headers=api.alice, json=sent)
    assert cancel.status_code == 409 and cancel.json()["reason"] == "command_not_applied"
    assert api.client.post(url, headers=api.alice, json=sent).json() == cancel.json()
    assert api.client.post(url, headers=api.alice, json={**sent, "quantity": "2"}).json()["reason"] == "command_id_conflict"
    api.register(api.bob)
    assert api.client.post(url, headers=api.bob, json=sent).status_code == 404
    api.client.app.state.legacy_cutover_origin = None
    assert api.send(sent).json() == cancel.json()  # A late arrival cannot apply the retired command.
    assert api.batch(batch["id"])["balance"] == batch["balance"]


def test_unused_review_is_session_bound_but_completed_retry_survives_relogin(api):
    plan = import_stock(api)
    enable(api)
    browser = str(uuid4())
    token = review(api, plan, browser).json()["review"]
    fresh = {**api.provider.add("synthetic-new-session", sid="session-fresh"), "Origin": ORIGIN}
    assert activate(api, token, fresh).json()["detail"] == "cutover_review_changed"
    web = {"Origin": ORIGIN}
    params = _start_callback(api.client, api.provider, "/v1/auth/login")
    assert api.client.get("/v1/auth/callback", params=params).status_code == 303
    web_token = review(api, plan, browser, web).json()["review"]
    params = _start_callback(api.client, api.provider, "/v1/auth/login")
    assert api.client.get("/v1/auth/callback", params=params).status_code == 303
    # The second Web handle is fresh even when Keycloak still uses the same SSO sid.
    assert activate(api, web_token, web).json()["detail"] == "cutover_review_changed"
    assert activate(api, token).status_code == 200
    assert activate(api, token, fresh).json()["state"] == "active"
    assert activate(api, web_token, web).json()["state"] == "active"
