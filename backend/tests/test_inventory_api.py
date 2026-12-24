from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from threading import Barrier
from time import monotonic, sleep
from uuid import uuid4

import httpx2
import pytest
from alembic import command
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from sqlalchemy import text

from test_authentication import ISSUER, ORIGIN, SyntheticProvider, _start_callback
from test_catalog_api import SyntheticCatalog
from timed.auth.oidc import AuthSettings
from timed.main import create_app


class InventoryClient:
    def __init__(self, client, owner, provider):
        self.client = client
        self.owner = owner
        self.provider = provider
        self.alice = provider.add("inventory-alice")
        self.bob = provider.add("inventory-bob", subject="synthetic-bob", sid="session-b")
        self.profile = self.register(self.alice)
        self.household = self.profile["personal_household_id"]
        self.cabinet = self.get("/cabinets").json()["items"][0]["id"]

    def register(self, headers):
        response = self.client.post("/v1/auth/session", headers=headers)
        assert response.status_code == 200, response.text
        return response.json()

    def get(self, path, *, headers=None, household=None, **params):
        return self.client.get(f"/v1/households/{household or self.household}{path}",
                               headers=self.alice if headers is None else headers, params=params)

    def payload(self, kind, entity_id=None, **fields):
        return {"kind": kind, "command_id": str(uuid4()), "entity_id": entity_id or str(uuid4()),
                "cabinet_id": self.cabinet, **fields}

    def send(self, body, *, headers=None, household=None):
        return self.client.post(f"/v1/households/{household or self.household}/commands", json=body,
                                headers=self.alice if headers is None else headers)

    def apply(self, kind, entity_id=None, **fields):
        payload = self.payload(kind, entity_id, **fields)
        result = self.send(payload)
        assert result.status_code == 200, result.text
        return result.json()["entity_id"]

    def start_stock(self, quantity="5"):
        place = self.apply("place.create", name="Synthetic shelf")
        batch = str(uuid4())
        item = self.apply("item.create", display_name="Synthetic stock", unit="pack",
                          batch_id=batch, batch={"place_id": place, "opening_quantity": quantity})
        return place, item, batch

    def cabinet_get(self, path, **kwargs):
        return self.get(f"/cabinets/{self.cabinet}{path}", **kwargs)

    def batch(self, batch_id):
        response = self.cabinet_get(f"/batches/{batch_id}")
        assert response.status_code == 200, response.text
        return response.json()

    def check_ledger(self, batch_id, expected, count):
        with self.owner.connect() as db:
            balance, total, entries = db.execute(text("""
                SELECT b.balance, COALESCE(sum(m.delta), 0), count(m.id)
                FROM app.batches b LEFT JOIN app.movements m ON (m.household_id, m.batch_id) = (b.household_id, b.id)
                WHERE b.id = :batch GROUP BY b.id
            """), {"batch": batch_id}).one()
        assert balance == total == Decimal(expected)
        assert entries == count

    def share_cabinet(self, role):
        bob = self.register(self.bob)
        with self.owner.begin() as db:
            household = db.scalar(text("INSERT INTO app.households(name) VALUES ('Synthetic family') RETURNING id"))
            db.execute(text("""
                INSERT INTO app.members(household_id, account_id, role)
                VALUES (:household, :alice, 'owner'), (:household, :bob, :role)
            """), {"household": household, "alice": self.profile["id"], "bob": bob["id"], "role": role})
            cabinet = db.scalar(text("""
                INSERT INTO app.cabinets(household_id, name) VALUES (:household, 'Synthetic family cabinet')
                RETURNING id
            """), {"household": household})
        self.household, self.cabinet = str(household), str(cabinet)
        return bob["id"]


@pytest.fixture
def inventory(local_postgresql):
    owner, alembic, settings = local_postgresql
    command.upgrade(alembic, "head")
    try:
        provider = SyntheticProvider()
        auth = AuthSettings(issuer=ISSUER, web_origin=ORIGIN, web_client_secret="synthetic-test-secret",
                            session_key=Fernet.generate_key().decode())
        app = create_app(settings.model_copy(update={
            "auth_enabled": True, "pool_size": 4, "statement_timeout_ms": 8000,
        }), auth_settings=auth, oidc_transport=httpx2.MockTransport(provider))
        with TestClient(app, base_url=ORIGIN, follow_redirects=False) as client:
            yield InventoryClient(client, owner, provider)
    finally:
        command.downgrade(alembic, "base")


def test_batches_places_and_expiry(inventory):
    api = inventory
    shelf, item, first = api.start_stock("2.25")
    drawer = api.apply("place.create", name="Synthetic drawer")
    batch_ids = {first}
    dated = []
    for expiry, quantity, expected in [
        ({"precision": "day", "value": "2030-01-18"}, "3", "2030-01-18"),
        ({"precision": "month", "value": "2032-02"}, "4", "2032-02-29"),
    ]:
        batch = api.apply("batch.add", item_id=item, batch={
            "place_id": drawer, "expiry": expiry, "opening_quantity": quantity,
            "acquired_on": "2026-12-01", "local_barcode": "000123",
        })
        batch_ids.add(batch)
        dated.append(batch)
        row = api.batch(batch)
        assert row["place_id"] == drawer
        assert row["expires_on"] == expected and row["expiry_precision"] == expiry["precision"]
        assert row["expiry_origin"] == "manual" and row["local_barcode"] == "000123"
    assert api.batch(first)["expires_on"] is None
    assert api.cabinet_get("/items").json()["items"] == [
        {"id": item, "display_name": "Synthetic stock", "unit": "pack", "balance": "9.25"},
    ]
    page = api.cabinet_get("/batches", item_id=item, limit=1).json()
    assert page["next_after"] == page["items"][0]["id"]
    remaining = api.cabinet_get("/batches", item_id=item, after=page["next_after"]).json()["items"]
    assert {row["id"] for row in page["items"] + remaining} == batch_ids
    api.apply("batch.update", dated[0], base_version=2, place_id=shelf)
    assert api.batch(dated[0])["expires_on"] == "2030-01-18"
    api.apply("batch.update", dated[0], base_version=3, place_id=drawer, expiry=None)
    assert api.batch(dated[0])["expires_on"] is None
    api.apply("place.rename", shelf, name="Synthetic renamed shelf", base_version=1)
    delete = api.send(api.payload("place.delete", shelf, base_version=2))
    assert delete.status_code == 409 and delete.json()["reason"] == "place_in_use"
    api.apply("batch.update", first, base_version=2, place_id=drawer)
    api.apply("place.delete", shelf, base_version=2)
    assert api.cabinet_get("/places").json()["items"] == [{"id": drawer, "name": "Synthetic drawer", "version": 1}]
    assert api.batch(first)["place_id"] == drawer
    api.check_ledger(first, "2.25", 1)


def test_ledger_and_replay_after_lost_response(inventory):
    api = inventory
    _, _, batch = api.start_stock()
    credit = api.payload("stock.credit", batch, base_version=2, quantity="1.250000")
    original = api.send(credit)
    assert original.status_code == 200, original.text
    api.apply("stock.debit", batch, base_version=3, quantity="2.5")
    replay = api.send({**credit, "quantity": "1.25"})
    assert replay.status_code == 200 and replay.json() == original.json()
    mismatch = api.send({**credit, "quantity": "1.5"})
    assert mismatch.status_code == 409 and mismatch.json()["reason"] == "command_id_conflict"
    assert Decimal(api.batch(batch)["balance"]) == Decimal("3.75")
    api.check_ledger(batch, "3.75", 3)
    page = api.cabinet_get(f"/batches/{batch}/movements", limit=1).json()
    rest = api.cabinet_get(f"/batches/{batch}/movements", before_at=page["next_before_at"],
                          before_id=page["next_before_id"]).json()
    assert [(entry["kind"], Decimal(entry["delta"])) for entry in page["items"] + rest["items"]] == [
        ("adjust", Decimal("-2.5")), ("purchase", Decimal("1.25")), ("opening", Decimal(5)),
    ]


def test_concurrent_credits_debits_and_duplicate(inventory):
    api = inventory
    _, _, batch = api.start_stock()

    def parallel(*payloads):
        barrier = Barrier(len(payloads))

        def send(body):
            barrier.wait(timeout=5)
            return api.send(body)

        with ThreadPoolExecutor(max_workers=len(payloads)) as pool:
            return list(pool.map(send, payloads))

    for kind, amount in [("stock.credit", "2"), ("stock.debit", "3")]:
        version = api.batch(batch)["version"]
        requests = [api.payload(kind, batch, base_version=version, quantity=amount) for _ in range(2)]
        responses = parallel(*requests)
        assert sorted(response.status_code for response in responses) == [200, 409]
        conflict = next(response.json() for response in responses if response.status_code == 409)
        assert conflict["reason"] == "stale_version" and conflict["server_version"] == version + 1
        api.apply(kind, batch, base_version=version + 1, quantity=amount)
    duplicate = api.payload("stock.debit", batch, base_version=6, quantity="2")
    first, second = parallel(duplicate, duplicate)
    assert first.status_code == second.status_code == 200 and first.json() == second.json()
    api.check_ledger(batch, "1", 6)


def test_insufficient_stock_is_replayed_without_negative_balance(inventory):
    api = inventory
    _, _, batch = api.start_stock("0.5")
    debit = api.payload("stock.debit", batch, base_version=2, quantity="0.500001")
    response = api.send(debit)
    assert response.status_code == 409 and response.json()["reason"] == "insufficient_stock"
    api.apply("stock.credit", batch, base_version=2, quantity="2")
    assert api.send(debit).json() == response.json()
    api.check_ledger(batch, "2.5", 2)
    invalid = api.send({**debit, "command_id": str(uuid4()), "quantity": 1})
    assert invalid.status_code == 422


def test_commit_failure_rolls_back_command_and_movement(inventory):
    api = inventory
    _, _, batch = api.start_stock()
    credit = api.payload("stock.credit", batch, base_version=2, quantity="2")
    with api.owner.begin() as db:
        db.execute(text("""
            CREATE FUNCTION app.test_fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'synthetic commit failure'; END;
            $$
        """))
        db.execute(text("""
            CREATE CONSTRAINT TRIGGER zz_test_commit AFTER INSERT ON app.movements
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.test_fail_at_commit()
        """))
    try:
        response = api.send(credit)
        assert response.status_code == 503 and "synthetic commit failure" not in response.text
        api.check_ledger(batch, "5", 1)
        assert api.batch(batch)["version"] == 2
        with api.owner.connect() as db:
            assert not db.scalar(text("SELECT EXISTS (SELECT FROM sync.commands WHERE id = :id)"),
                                 {"id": credit["command_id"]})
    finally:
        with api.owner.begin() as db:
            db.execute(text("DROP TRIGGER zz_test_commit ON app.movements"))
            db.execute(text("DROP FUNCTION app.test_fail_at_commit()"))
    assert api.send(credit).status_code == 200
    api.check_ledger(batch, "7", 2)


def test_foreign_inventory_and_read_only_membership(inventory):
    api = inventory
    _, _, batch = api.start_stock()
    bob = api.register(api.bob)
    assert api.get("/cabinets", headers={}).status_code == 401
    assert api.cabinet_get("/items", headers=api.bob).status_code == 404
    assert api.cabinet_get(f"/batches/{batch}/movements", headers=api.bob).status_code == 404
    assert api.send(api.payload("stock.credit", batch, base_version=2, quantity="1"),
                    headers=api.bob).status_code == 404
    assert api.cabinet_get("/places", headers=api.bob, household=bob["personal_household_id"]).status_code == 404
    api.share_cabinet("reader")
    _, _, shared_batch = api.start_stock()
    assert api.cabinet_get("/items", headers=api.bob).status_code == 200
    assert api.send(api.payload("stock.credit", shared_batch, base_version=2, quantity="1"),
                    headers=api.bob).status_code == 403
    assert api.send(api.payload("stock.credit", batch, base_version=2, quantity="1")).status_code == 404
    api.check_ledger(batch, "5", 1)
    api.check_ledger(shared_batch, "5", 1)


def test_revocation_wins_while_writer_waits_for_household_lock(inventory):
    api = inventory
    editor = api.share_cabinet("editor")
    _, _, batch = api.start_stock()
    before = api.payload("stock.credit", batch, base_version=2, quantity="1")
    assert api.send(before, headers=api.bob).status_code == 200
    waiting = api.payload("stock.debit", batch, base_version=3, quantity="1")
    with ThreadPoolExecutor(max_workers=1) as pool:
        with api.owner.begin() as revoker:
            holder = revoker.scalar(text("SELECT pg_backend_pid()"))
            revoker.execute(text("SELECT id FROM app.households WHERE id = :id FOR UPDATE"), {"id": api.household})
            revoker.execute(text("""
                UPDATE app.members SET revoked_at = now() WHERE household_id = :id AND account_id = :editor
            """), {"id": api.household, "editor": editor})
            future = pool.submit(api.send, waiting, headers=api.bob)
            with api.owner.connect() as observer:
                deadline = monotonic() + 5
                while not observer.scalar(text("""
                    SELECT EXISTS (SELECT FROM pg_locks
                        WHERE NOT granted AND :holder = ANY(pg_blocking_pids(pid)))
                """), {"holder": holder}):
                    assert monotonic() < deadline, "Writer did not wait on the household lock"
                    sleep(0.02)
        assert future.result(timeout=10).status_code == 404
    assert api.send(before, headers=api.bob).status_code == 404
    assert api.cabinet_get("/items", headers=api.bob).status_code == 404
    api.check_ledger(batch, "6", 2)


def test_catalog_requires_market_admission_and_rolls_back_partial_item(inventory):
    api = inventory
    place = api.apply("place.create", name="Synthetic shelf")
    synthetic = SyntheticCatalog(api.owner)
    with api.owner.begin() as db:
        public = synthetic.item(db, number=8611)
        restricted = synthetic.item(db, number=8612, distribution="restricted")
    batch = str(uuid4())
    allowed = api.payload("item.create", display_name="Synthetic selected name", unit="pack", batch_id=batch,
                          batch={"place_id": place, "catalog": {"market": "KG", "package_id": str(public["package"])}})
    applied = api.send(allowed)
    assert applied.status_code == 200, applied.text
    assert api.batch(batch)["package_id"] == str(public["package"])
    assert api.batch(batch)["expires_on"] is None
    for market, package in [("KG", restricted["package"]), ("RU", public["package"]), ("KG", uuid4())]:
        denied = api.payload("item.create", display_name="Synthetic rejected", unit="pack", batch_id=str(uuid4()),
                             batch={"place_id": place, "catalog": {"market": market, "package_id": str(package)}})
        response = api.send(denied)
        assert response.status_code == 422 and response.json()["reason"] == "catalog_not_available"
        assert api.send(denied).json() == response.json()
        with api.owner.connect() as db:
            assert not db.scalar(text("SELECT EXISTS (SELECT FROM app.items WHERE id = :id)"),
                                 {"id": denied["entity_id"]})
    with api.owner.begin() as db:
        db.execute(text("UPDATE ingest.imports SET state = 'withdrawn' WHERE id = :id"), {"id": public["release"]})
    assert api.send(allowed).json() == applied.json()
    denied = api.payload("batch.add", item_id=allowed["entity_id"], batch=allowed["batch"])
    assert api.send(denied).json()["reason"] == "catalog_not_available"
    with api.client.app.state.database.transaction() as session:
        assert not session.scalar(text("SELECT has_table_privilege('catalog.packages', 'SELECT')"))
        assert not session.scalar(text("SELECT has_column_privilege('app.batches', 'balance', 'UPDATE')"))
        assert not session.scalar(text("SELECT has_table_privilege('app.movements', 'UPDATE')"))


def test_browser_writes_require_exact_origin(inventory):
    api = inventory
    params = _start_callback(api.client, api.provider, "/v1/auth/login")
    assert api.client.get("/v1/auth/callback", params=params).status_code == 303
    payload = api.payload("place.create", name="Synthetic browser shelf")
    assert api.send(payload, headers={}).status_code == 403
    assert api.send(payload, headers={"Origin": "https://example.invalid"}).status_code == 403
    assert api.send(payload, headers={"Origin": ORIGIN}).status_code == 200


def test_inventory_migration_owner_privileges_and_downgrade(inventory, local_postgresql):
    api = inventory
    _, alembic, _ = local_postgresql
    _, _, batch = api.start_stock()
    database = api.client.app.state.database
    revision = ScriptDirectory.from_config(alembic).get_revision("0006_inventory_api")

    with api.owner.connect() as db:
        assert db.scalar(text("""
            SELECT p.prosecdef AND NOT (r.rolsuper OR r.rolbypassrls)
              AND p.proowner = n.nspowner
              AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
              AND NOT EXISTS (
                  SELECT FROM aclexplode(p.proacl) acl
                  WHERE acl.grantee NOT IN (p.proowner, 'timed_runtime'::regrole)
              )
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            JOIN pg_roles r ON r.oid = p.proowner
            WHERE p.oid = 'app.inventory_package_allowed(text,uuid)'::regprocedure
        """))

    command.downgrade(alembic, "0005_catalog_api")
    with database.transaction() as session:
        assert not session.scalar(text("SELECT has_column_privilege('app.places','name','UPDATE')"))
        assert not session.scalar(text("SELECT has_column_privilege('app.places','deleted_at','UPDATE')"))
        assert session.scalar(text("SELECT to_regprocedure('app.inventory_package_allowed(text,uuid)')")) is None
        migration = MigrationContext.configure(session.connection())
        with Operations.context(migration), pytest.raises(RuntimeError, match="existing app and catalog_api schema owner"):
            revision.module.upgrade()
    api.check_ledger(batch, "5", 1)
    assert api.batch(batch)["unit"] == "pack"

    command.upgrade(alembic, "head")
    api.apply("stock.credit", batch, base_version=2, quantity="1")
    api.check_ledger(batch, "6", 2)


def test_command_error_shapes_are_published(inventory):
    api = inventory
    paths = api.client.get("/openapi.json").json()["paths"]
    responses = paths["/v1/households/{household_id}/commands"]["post"]["responses"]
    for status, models in {
        "404": {"InventoryError", "CommandResult"},
        "422": {"InvalidCommandRequest", "CommandResult"},
    }.items():
        schema = responses[status]["content"]["application/json"]["schema"]
        assert {variant["$ref"].rsplit("/", 1)[1] for variant in schema["anyOf"]} == models

    missing = api.send(api.payload("place.create", name="Synthetic shelf"), household=str(uuid4()))
    assert missing.status_code == 404 and isinstance(missing.json()["detail"], str)
    rejected = api.send(api.payload("place.delete", base_version=1))
    assert rejected.status_code == 404 and rejected.json()["reason"] == "not_found"
    malformed = api.send(api.payload("place.create", name=""))
    assert malformed.status_code == 422 and isinstance(malformed.json()["detail"], list)
    place = api.apply("place.create", name="Synthetic shelf")
    unknown_unit = api.send(api.payload("item.create", display_name="Synthetic", unit="synthetic_unknown",
                                       batch_id=str(uuid4()), batch={"place_id": place}))
    assert unknown_unit.status_code == 422 and unknown_unit.json()["reason"] == "unknown_unit"
