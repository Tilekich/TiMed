import os
from statistics import median, quantiles
from time import perf_counter
from uuid import UUID, uuid4

import pytest
from alembic import command
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.pool import NullPool

from timed.config import database_url
from timed.main import create_app


def synthetic_gtin(sequence: int, *, length: int = 14) -> str:
    body = str(sequence).zfill(length - 1)
    check = -sum(int(digit) * (3 if i % 2 == 0 else 1) for i, digit in enumerate(reversed(body))) % 10
    return body + str(check)


class SyntheticCatalog:
    def __init__(self, owner):
        self.owner = owner

    def record(self, connection, release):
        return connection.scalar(text("""
            INSERT INTO ingest.records(import_id, relation_name, row_locator, raw, raw_sha256)
            VALUES (:release, 'synthetic', CAST(gen_random_uuid() AS text), '{}', repeat('c',64))
            RETURNING id
        """), {"release": release})

    def release(self, connection, *, distribution="permitted", fetched_offset=-2):
        source = connection.scalar(text("""
            INSERT INTO ingest.sources(code, origin, distribution)
            VALUES (CAST(gen_random_uuid() AS text), 'Synthetic test only', :distribution) RETURNING id
        """), {"distribution": distribution})
        release = connection.scalar(text("""
            INSERT INTO ingest.imports(source_id, file_sha256, parser_version, fetched_at)
            VALUES (:source, repeat('a',64), 'synthetic-v1',
                    now() + :fetched_offset * interval '1 day') RETURNING id
        """), {"source": source, "fetched_offset": fetched_offset})
        return source, release

    def publish(self, connection, release, *, expiry=1):
        connection.execute(text("UPDATE ingest.imports SET state='checked' WHERE id=:release"), {"release": release})
        connection.execute(text("""
            UPDATE ingest.imports SET state='published', fresh_until=now() + :expiry * interval '1 day'
            WHERE id=:release
        """), {"release": release, "expiry": expiry})

    def add_review(self, connection, item, decision="approve"):
        connection.execute(text("""
            INSERT INTO catalog.reviews(gtin,market,revision,decision,selected_claim,reviewer_ref,rationale)
            SELECT gtin, :market, revision, :decision, :claim, 'synthetic-reviewer', 'synthetic evidence'
            FROM catalog.gtin_cases WHERE gtin=:gtin
        """), {
            "market": item["market"], "gtin": item["gtin"], "decision": decision,
            "claim": item["claim"] if decision == "approve" else None,
        })

    def ingredient(self, connection, product_id, record_id, label):
        substance = connection.scalar(
            text("INSERT INTO catalog.substances(label) VALUES (:label) RETURNING id"), {"label": label},
        )
        connection.execute(text("""
            INSERT INTO catalog.composition(product_id,substance_id,record_id)
            VALUES (:product,:substance,:record)
        """), {"product": product_id, "substance": substance, "record": record_id})

    def item(
        self, connection, *, number, market="KG", name="Synthetic catalog fixture",
        ingredient="Synthetic ingredient", active=True, registration=True,
        reg_end=1, distribution="permitted", publish=True, expiry=1, fetched_offset=-2,
        approve=True, basis_release=None, digits=None, product=None, existing=None,
        dosage_method="source",
    ):
        source, release = existing or self.release(
            connection, distribution=distribution, fetched_offset=fetched_offset,
        )
        record = self.record(connection, release)
        basis = self.record(connection, basis_release) if basis_release else record
        if product is None:
            form = connection.scalar(text("""
                INSERT INTO catalog.forms(label) VALUES ('Synthetic presentation form') RETURNING id
            """))
            product = connection.scalar(text("""
                INSERT INTO catalog.products(kind,form_id,basis_record)
                VALUES ('medicine',:form,:basis) RETURNING id
            """), {"form": form, "basis": basis})
            connection.execute(text("""
                INSERT INTO catalog.trade_names(product_id,label,record_id)
                VALUES (:product,:name,:record)
            """), {"product": product, "name": name, "record": record})
            if ingredient:
                self.ingredient(connection, product, record, ingredient)
        package = connection.scalar(text("""
            INSERT INTO catalog.packages(product_id,presentation,basis_record)
            VALUES (:product,'Synthetic pack',:basis) RETURNING id
        """), {"product": product, "basis": record})
        connection.execute(text("""
            INSERT INTO catalog.package_sources(package_id,record_id,is_active,dosage_text,dosage_method)
            VALUES (:package,:record,:active,'Synthetic package marking',:dosage_method)
        """), {"package": package, "record": record, "active": active, "dosage_method": dosage_method})
        maker = connection.scalar(text("""
            INSERT INTO catalog.manufacturers(label) VALUES ('Synthetic manufacturer') RETURNING id
        """))
        connection.execute(text("""
            INSERT INTO catalog.package_makers(package_id,record_id,maker_id,role)
            VALUES (:package,:record,:maker,'manufacturer')
        """), {"package": package, "record": record, "maker": maker})
        if registration:
            connection.execute(text("""
                INSERT INTO catalog.registrations(product_id,package_id,record_id,country,is_active,valid_from,valid_to)
                VALUES (:product,:package,:record,:market,true,CURRENT_DATE - 3,CURRENT_DATE + CAST(:end AS integer))
            """), {
                "product": product, "package": package, "record": record, "market": market,
                "end": reg_end,
            })
        raw_digits = digits or synthetic_gtin(number)
        gtin = raw_digits.zfill(14)
        connection.execute(text("INSERT INTO catalog.gtin_cases(gtin) VALUES (:gtin) ON CONFLICT DO NOTHING"), {"gtin": gtin})
        claim = connection.scalar(text("""
            INSERT INTO catalog.claims(gtin,market,package_id,record_id,raw_code,digits)
            VALUES (:gtin,:market,:package,:record,CAST(:raw_digits AS text),CAST(:raw_digits AS text)) RETURNING id
        """), {"gtin": gtin, "market": market, "package": package, "record": record, "raw_digits": raw_digits})
        item = dict(product=product, package=package, claim=claim, gtin=gtin,
                    record=record, release=release, source=source, market=market)
        if approve:
            self.add_review(connection, item)
        if publish:
            self.publish(connection, release, expiry=expiry)
        return item

    def conflict(self, connection, items):
        gtin = items[0]["gtin"]
        conflict = connection.scalar(text("""
            INSERT INTO catalog.conflicts(gtin,category,analysis_version,evidence)
            VALUES (:gtin,'lexical_difference','synthetic-v1','{}') RETURNING id
        """), {"gtin": gtin})
        connection.execute(text("""
            INSERT INTO catalog.conflict_claims(gtin,conflict_id,market,claim_id)
            VALUES (:gtin,:conflict,:market,:claim)
        """), [dict(gtin=gtin, conflict=conflict, market=item["market"], claim=item["claim"]) for item in items])


@pytest.fixture
def public_catalog(local_postgresql):
    owner, alembic, runtime = local_postgresql
    reader_secret = os.environ.get("TIMED_TEST_CATALOG_DATABASE_URL")
    if not reader_secret:
        pytest.skip("Set TIMED_TEST_CATALOG_DATABASE_URL to the dedicated synthetic catalog login")
    reader = database_url(SecretStr(reader_secret))
    app_role = database_url(runtime.database_url)
    assert (reader.host, reader.port, reader.database) == (app_role.host, app_role.port, app_role.database)
    assert reader.username not in {app_role.username, owner.url.username}
    command.upgrade(alembic, "head")
    try:
        settings = runtime.model_copy(update={"catalog_database_url": SecretStr(reader_secret)})
        with TestClient(create_app(settings)) as client:
            yield client, SyntheticCatalog(owner), settings
    finally:
        command.downgrade(alembic, "base")


def _lookup(client, gtin, market="KG", **params):
    return client.get("/v1/catalog/lookup", params={"market": market, "code": gtin, **params})


def _search(client, prefix, market="KG", **params):
    return client.get("/v1/catalog/search", params={"market": market, "q": prefix, **params})


def test_search_packages_and_keyset_pagination(public_catalog):
    client, catalog, _ = public_catalog
    with catalog.owner.begin() as connection:
        release = catalog.release(connection)
        first = catalog.item(connection, number=101, name="Синтетика А", ingredient="Ңур компонент",
                             publish=False, existing=release)
        second_pack = catalog.item(connection, number=102, product=first["product"],
                                   publish=False, existing=release, dosage_method="label_parser")
        connection.execute(text("""
            INSERT INTO catalog.trade_names(product_id,label,record_id,is_alias)
            VALUES (:product,'Особый алиас',:record,true)
        """), first)
        catalog.publish(connection, release[1])
        second = catalog.item(connection, number=103, name="Синтетика Б")
        ru = catalog.item(connection, number=104, market="RU", name="Синтетика В")

    first_page = _search(client, "СИНТЕТИКА", limit=1)
    assert first_page.status_code == 200
    assert first_page.headers["cache-control"] == "no-store"
    page = first_page.json()
    following = _search(client, "синтетика", limit=1, after=page["next_after"]).json()
    assert following["next_after"] is None
    assert {r["id"] for r in page["items"] + following["items"]} == {str(first["product"]), str(second["product"])}
    assert [r["id"] for r in _search(client, "синтетика", market="RU").json()["items"]] == [str(ru["product"])]
    assert _search(client, "особый").json()["items"][0]["id"] == str(first["product"])
    assert _search(client, "ҢУР", by="substance").json()["items"][0]["id"] == str(first["product"])
    assert _search(client, "ҢУР").json()["items"] == []
    assert _search(client, "%_").json()["items"] == []

    path = f"/v1/catalog/products/{first['product']}"
    card = client.get(path, params={"market": "KG", "limit": 1}).json()
    other = client.get(path, params={"market": "KG", "limit": 1, "after": card["next_after"]}).json()
    assert card["substances"] == ["Ңур компонент"]
    assert card["form"] == "Synthetic presentation form"
    assert {p["id"] for p in card["packages"] + other["packages"]} == {
        str(first["package"]), str(second_pack["package"]),
    }
    assert client.get(path, params={"market": "RU"}).status_code == 404
    pack = client.get(f"/v1/catalog/packages/{first['package']}", params={"market": "KG"}).json()
    assert pack["dosage_text"] == "Synthetic package marking"
    assert pack["manufacturers"] == ["Synthetic manufacturer"]
    assert client.get(f"/v1/catalog/packages/{second_pack['package']}", params={"market": "KG"}).json()["dosage_text"] is None


def test_gtin_lookup_handles_unknown_unconfirmed_ambiguous_and_conflicted(public_catalog):
    client, catalog, _ = public_catalog
    ean8 = synthetic_gtin(17, length=8)
    with catalog.owner.begin() as connection:
        known = catalog.item(connection, number=201, digits=ean8)
        left = catalog.item(connection, number=202, approve=False)
        right = catalog.item(connection, number=202, market="RU", approve=False)
        single = catalog.item(connection, number=203, approve=False)
        private = catalog.item(connection, number=204, distribution="restricted")

    assert _lookup(client, ean8).status_code == 422
    assert _lookup(client, ean8, symbology="ean8").json() == {
        "status": "found", "product_id": str(known["product"]), "package_id": str(known["package"]),
    }
    assert _lookup(client, known["gtin"], market="RU").json() == {"status": "unknown"}
    assert _lookup(client, known["gtin"], symbology="gs1").json()["status"] == "found"
    assert _lookup(client, "(01)" + known["gtin"], symbology="gs1").status_code == 422
    assert _lookup(client, synthetic_gtin(999)).json() == {"status": "unknown"}
    assert _lookup(client, private["gtin"]).json() == {"status": "unknown"}
    assert _lookup(client, single["gtin"]).json() == {"status": "unresolved", "reason": "review_required"}
    assert _lookup(client, left["gtin"]).json() == {"status": "unresolved", "reason": "ambiguous"}
    assert client.get(f"/v1/catalog/packages/{single['package']}", params={"market": "KG"}).status_code == 404

    with catalog.owner.begin() as connection:
        catalog.conflict(connection, [left, right])
        catalog.add_review(connection, left)
    assert _lookup(client, left["gtin"]).json() == {"status": "unresolved", "reason": "conflict"}
    pack = client.get(f"/v1/catalog/packages/{left['package']}", params={"market": "KG"}).json()
    assert pack["manual_only"] is True and "gtin" not in pack

    with catalog.owner.begin() as connection:
        # New private evidence invalidates the earlier public decision without revealing its details.
        hidden = catalog.item(connection, number=205, digits=ean8, distribution="restricted", approve=False)
        catalog.conflict(connection, [known, hidden])
    assert _lookup(client, known["gtin"]).json() == {"status": "unresolved", "reason": "review_required"}
    assert client.get(f"/v1/catalog/packages/{known['package']}", params={"market": "KG"}).status_code == 404
    with catalog.owner.begin() as connection:
        catalog.add_review(connection, known)
    assert _lookup(client, known["gtin"]).json() == {"status": "unresolved", "reason": "review_required"}


def test_release_source_dates_registration_and_retirement(public_catalog):
    client, catalog, _ = public_catalog
    with catalog.owner.begin() as connection:
        hidden = [
            catalog.item(connection, number=301, publish=False),
            catalog.item(connection, number=302, expiry=-1),
            catalog.item(connection, number=303, active=None),
            catalog.item(connection, number=304, registration=False),
            catalog.item(connection, number=305, reg_end=None),
            catalog.item(connection, number=306, reg_end=-1),
            catalog.item(connection, number=307, fetched_offset=1, expiry=2),
            catalog.item(connection, number=308, distribution="unknown"),
        ]
        revoke_rights = catalog.item(connection, number=309, name="Synthetic rights")
        retire_pack = catalog.item(connection, number=310, name="Synthetic retirement")
        withdraw = catalog.item(connection, number=311, name="Synthetic withdrawal")
        blocked = catalog.item(connection, number=312, approve=False)
        catalog.add_review(connection, blocked, decision="block")
        assert connection.execute(text("""
            SELECT catalog_api.market_day('KG', TIMESTAMPTZ '2026-12-22 19:30:00+00')::text,
                   catalog_api.market_day('RU', TIMESTAMPTZ '2026-12-22 19:30:00+00')::text
        """)).one() == ("2026-12-23", "2026-12-22")
    assert len(_search(client, "Synthetic").json()["items"]) == 3
    assert _lookup(client, blocked["gtin"]).json() == {"status": "unresolved", "reason": "review_required"}
    for item in hidden:
        assert _lookup(client, item["gtin"]).json() == {"status": "unknown"}
        assert client.get(f"/v1/catalog/products/{item['product']}", params={"market": "KG"}).status_code == 404
        assert client.get(f"/v1/catalog/packages/{item['package']}", params={"market": "KG"}).status_code == 404
    with catalog.owner.begin() as connection:
        connection.execute(text("UPDATE ingest.sources SET distribution='restricted' WHERE id=:source"), revoke_rights)
        connection.execute(text("UPDATE catalog.packages SET retired_at=now() WHERE id=:package"), retire_pack)
        connection.execute(text("UPDATE ingest.imports SET state='withdrawn' WHERE id=:release"), withdraw)
    for item in (revoke_rights, retire_pack, withdraw):
        assert _lookup(client, item["gtin"]).json() == {"status": "unknown"}
    assert _search(client, "Synthetic").json()["items"] == []


def test_provenance_and_database_privileges(public_catalog):
    client, catalog, settings = public_catalog
    with catalog.owner.begin() as connection:
        _, private_release = catalog.release(connection, distribution="restricted")
        private_basis = catalog.item(connection, number=401, basis_release=private_release)
        open_item = catalog.item(connection, number=402, publish=False)
        private_record = catalog.record(connection, private_release)
        connection.execute(text("""
            INSERT INTO catalog.trade_names(product_id,label,record_id,is_alias)
            VALUES (:product,'Synthetic hidden alias',:record,true)
        """), {"product": open_item["product"], "record": private_record})
        catalog.ingredient(connection, open_item["product"], private_record, "Synthetic hidden ingredient")
        catalog.publish(connection, open_item["release"])
        # The legacy internal approval sees the claim with private product provenance.
        assert connection.scalar(text("SELECT count(*) FROM catalog.reviewed_gtins WHERE gtin=:gtin"), private_basis) == 1
    assert _lookup(client, private_basis["gtin"]).json() == {"status": "unknown"}
    assert _search(client, "Synthetic hidden").json()["items"] == []
    assert _search(client, "Synthetic hidden", by="substance").json()["items"] == []
    card = client.get(f"/v1/catalog/products/{open_item['product']}", params={"market": "KG"}).json()
    assert card["substances"] == ["Synthetic ingredient"]
    with pytest.raises(DBAPIError) as sealed:
        with catalog.owner.begin() as connection:
            connection.execute(text("""
                INSERT INTO catalog.trade_names(product_id,label,record_id)
                VALUES (:product,'Synthetic late name',:record)
            """), open_item)
    assert sealed.value.orig.sqlstate == "23514"
    reader = create_engine(database_url(settings.catalog_database_url), poolclass=NullPool, hide_parameters=True)
    try:
        with reader.connect() as connection:
            for target in ("ingest.records", "app.accounts", "catalog.products", "catalog_api.eligible_claims"):
                with pytest.raises(DBAPIError) as denied:
                    connection.execute(text(f"SELECT 1 FROM {target}"))
                assert denied.value.orig.sqlstate == "42501"
                connection.rollback()
        with client.app.state.catalog_database.transaction() as session:
            assert session.scalar(text("SHOW transaction_read_only")) == "on"
        with client.app.state.database.transaction() as session:
            with pytest.raises(DBAPIError) as denied:
                session.execute(text("SELECT catalog_api.lookup('KG', '00000000000017')"))
            assert denied.value.orig.sqlstate == "42501"
            session.rollback()
    finally:
        reader.dispose()
    bad = settings.model_copy(update={"catalog_database_url": settings.database_url})
    with TestClient(create_app(bad)) as bad_client:
        assert _search(bad_client, "Synthetic").status_code == 503


def test_request_bounds_and_disabled_catalog(public_catalog):
    client, _, settings = public_catalog
    for prefix, kwargs in (("x", {}), (" " * 4, {}), ("x" * 101, {}), ("abc", {"limit": 51}),
                           ("abc", {"after": "not-a-uuid"}), ("abc", {"market": "kg"})):
        assert _search(client, prefix, **kwargs).status_code == 422
    with TestClient(create_app(settings.model_copy(update={"catalog_database_url": None}))) as disabled:
        assert _search(disabled, "Synthetic").status_code == 503


def test_catalog_index_plans_and_request_timings(public_catalog):
    if os.environ.get("TIMED_TEST_CATALOG_PERF") != "1":
        pytest.skip("Set TIMED_TEST_CATALOG_PERF=1 for the 30,000-item synthetic performance test")
    client, catalog, _ = public_catalog
    with catalog.owner.begin() as connection:
        _, release = catalog.release(connection)
        connection.execute(text("""
            CREATE TEMP TABLE catalog_api_synthetic_seed ON COMMIT DROP AS
            SELECT n, CAST(:release AS uuid) AS release_id, gen_random_uuid() AS record_id,
                   gen_random_uuid() AS product_id, gen_random_uuid() AS package_id,
                   gen_random_uuid() AS substance_id, gen_random_uuid() AS claim_id,
                   body || ((10 - (
                        SELECT sum(substr(body, i, 1)::int * CASE WHEN i % 2 = 1 THEN 3 ELSE 1 END)
                        FROM generate_series(1, 13) i
                   ) % 10) % 10)::text AS gtin
            FROM (SELECT n, lpad(n::text, 13, '0') AS body FROM generate_series(1, 30000) n) seed
        """), {"release": release})
        connection.exec_driver_sql("""
            INSERT INTO ingest.records(id,import_id,relation_name,row_locator,raw,raw_sha256)
                SELECT record_id,release_id,'synthetic',n::text,'{}',repeat('b',64) FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.products(id,kind,basis_record)
                SELECT product_id,'medicine',record_id FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.trade_names(product_id,label,record_id)
                SELECT product_id,CASE WHEN n=15000 THEN 'Indexed sentinel name' ELSE 'Synthetic name ' || n END,
                       record_id FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.substances(id,label)
                SELECT substance_id,CASE WHEN n=15000 THEN 'Indexed sentinel substance'
                                  ELSE 'Synthetic substance ' || n END FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.composition(product_id,substance_id,record_id)
                SELECT product_id,substance_id,record_id FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.packages(id,product_id,basis_record)
                SELECT package_id,product_id,record_id FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.package_sources(package_id,record_id,is_active)
                SELECT package_id,record_id,true FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.registrations(product_id,package_id,record_id,country,is_active,valid_from,valid_to)
                SELECT product_id,package_id,record_id,'KG',true,CURRENT_DATE-1,CURRENT_DATE+1
                FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.gtin_cases(gtin) SELECT gtin FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.claims(id,gtin,market,package_id,record_id,raw_code,digits)
                SELECT claim_id,gtin,'KG',package_id,record_id,gtin,gtin FROM catalog_api_synthetic_seed;
            INSERT INTO catalog.reviews(gtin,market,revision,decision,selected_claim,reviewer_ref,rationale)
                SELECT gtin,'KG',1,'approve',claim_id,'synthetic','synthetic performance fixture'
                FROM catalog_api_synthetic_seed;
        """, execution_options={"no_parameters": True})
        catalog.publish(connection, release)
        selected = connection.execute(text("""
            SELECT product_id, package_id, gtin FROM catalog_api_synthetic_seed WHERE n=15000
        """)).one()

    plans = {
        "catalog_api_name_prefix": """
            SELECT product_id FROM catalog.trade_names
            WHERE catalog_api.fold(label) COLLATE pg_catalog."C" ^@ catalog_api.fold('Indexed sentinel')
        """,
        "catalog_api_substance_prefix": """
            SELECT id FROM catalog.substances
            WHERE catalog_api.fold(label) COLLATE pg_catalog."C" ^@ catalog_api.fold('Indexed sentinel')
        """,
        "gtin_cases_pkey": f"SELECT revision FROM catalog.gtin_cases WHERE gtin = '{synthetic_gtin(15000)}'",
    }
    with catalog.owner.begin() as connection:
        for table in (
            "trade_names", "substances", "composition", "products", "packages",
            "claims", "gtin_cases", "reviews", "package_sources", "registrations",
        ):
            connection.execute(text(f"ANALYZE catalog.{table}"))
        connection.execute(text("ANALYZE ingest.records"))
        for expected, query in plans.items():
            plan = "\n".join(connection.execute(text("EXPLAIN (ANALYZE, BUFFERS) " + query)).scalars())
            assert expected in plan

    checks = {
        "name": (lambda: _search(client, "Indexed sentinel name"), 1),
        "substance": (lambda: _search(client, "Indexed sentinel substance", by="substance"), 1),
        "broad": (lambda: _search(client, "Synthetic name", limit=20), 20),
        "gtin": (lambda: _lookup(client, selected.gtin), None),
    }
    for name, (request, count) in checks.items():
        elapsed = []
        for _ in range(12):
            start = perf_counter()
            response = request()
            elapsed.append((perf_counter() - start) * 1000)
            assert response.status_code == 200, (name, elapsed[-1])
            payload = response.json()
            if count is not None:
                assert len(payload["items"]) == count
            else:
                assert payload["package_id"] == str(selected.package_id)
        p95 = quantiles(elapsed, n=20, method="inclusive")[-1]
        print(f"{name}: median={median(elapsed):.2f} ms p95={p95:.2f} ms")
