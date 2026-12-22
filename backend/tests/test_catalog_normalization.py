import hashlib
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

import pytest
from alembic import command
from pydantic import SecretStr
from sqlalchemy import text

from timed.config import database_url
from timed.ingest.adapters import KG_FIELDS, RU_FIELDS, prepare_snapshot
from timed.ingest.loader import StagingSettings, load_snapshot
from timed.ingest.normalize import normalize_catalog
from timed.ingest.projection import parse_gtin
from timed.ingest.snapshot import SnapshotError, read_manifest

OBSERVED_AT = datetime(2026, 12, 22, tzinfo=timezone.utc)
EAN = "0000000000017"
GTIN = EAN.zfill(14)


def _sqlite_table(db, relation, fields, rows):
    columns = sorted(fields)
    db.execute(f"CREATE TABLE {relation} ({','.join(columns)})")
    for row in rows:
        db.execute(
            f"INSERT INTO {relation} VALUES ({','.join('?' for _ in columns)})",
            [row.get(column) for column in columns],
        )


def _sources(directory: Path) -> dict[str, Path]:
    kg = directory / "kg.db"
    with closing(sqlite3.connect(kg)) as db, db:
        _sqlite_table(db, "medications", KG_FIELDS["medications"], [
            {"id": "kg-01", "brand_name_ru": "Synthetic KG", "brand_name": "Synthetic KG",
             "manufacturer": "Synthetic maker KG", "country": "Кыргызстан", "drug_form": "Synthetic form A",
             "registration_number": "SYN-KG", "registration_date": "2025-02-01T00:00:00+06:00",
             "registration_expiration_date": "2029-02-01", "is_active": 1},
        ])
        _sqlite_table(db, "packages", KG_FIELDS["packages"], [
            {"id": "kg-p1", "medication_id": "kg-01", "gtin": EAN, "gtin_key": GTIN, "dosage_raw": "1 мг",
             "quantity": 12.5, "package_type": "Synthetic carton", "is_active": 1},
            {"id": "kg-p2", "medication_id": "kg-01", "gtin": "1234", "dosage_raw": "2 мг / 5 мл",
             "quantity": -1, "package_type": "Synthetic carton", "is_active": 1},
        ])
        _sqlite_table(db, "documents", KG_FIELDS["documents"], [])

    ru = directory / "ru.db"
    with closing(sqlite3.connect(ru)) as db, db:
        db.execute("CREATE TABLE source_snapshots (id INTEGER PRIMARY KEY)")
        db.execute("INSERT INTO source_snapshots VALUES (1)")
        _sqlite_table(db, "packages", RU_FIELDS, [
            {"id": 1, "snapshot_id": 1, "source_record_number": 10, "gtin_raw": GTIN, "gtin14": GTIN,
             "brand_name": "Synthetic RU", "label_name": "Synthetic RU variant", "dosage_raw": "5 мг",
             "dosage_normalized_by_source": "5 mg", "manufacturer": "Synthetic maker RU",
             "manufacturing_country_raw": "Россия", "drug_form": "Synthetic form B",
             "registration_number": "SYN-RU", "registration_date_raw": "2025-02-01",
             "registration_holder": "Synthetic holder", "esklp_status": "Synthetic status",
             "primary_package_description": "Synthetic primary pack", "primary_package_type": "Synthetic type",
             "primary_package_count_raw": "2 x 3", "primary_package_size_raw": "0.500",
             "source_fields": '{"prod_name":"Synthetic evidence"}'},
        ])

    web = directory / "web.json"
    web.write_text(json.dumps([
        {"id": "web-01", "name": "Synthetic Web", "aliases": ["Synthetic alias"], "barcode": EAN,
         "category": "БАД", "packSize": "15 капсул", "dosage": "3 мг", "manufacturer": "Synthetic Web maker"},
        {"id": "web-02", "name": "Synthetic no barcode", "barcode": None, "qrCode": "synthetic-link"},
    ], indent=2, ensure_ascii=False), encoding="utf-8")
    return {"kg": kg, "ru": ru, "web": web}


def _prepare(code: str, path: Path, directory: Path) -> tuple[Path, Path]:
    target = directory / code
    target.mkdir()
    return prepare_snapshot(
        code, path, target, checksum=hashlib.sha256(path.read_bytes()).hexdigest(),
        source_version="synthetic-v1", fetched_at=OBSERVED_AT,
    )


@pytest.mark.parametrize(("value", "expected"), [
    (EAN, (EAN, GTIN, None)),
    ("００００-０００００００１７", (EAN, GTIN, None)),
    ("96385074", ("96385074", None, "unknown_eight_digit_symbology")),
    ("0000000000018", ("0000000000018", None, "invalid_gtin_check_digit")),
    ("0000000000000", (None, None, "invalid_gtin_format")),
    ("(01)00000000000017", (None, None, "invalid_gtin_format")),
    (17, (None, None, "non_text_gtin")),
])
def test_gtin_validation_is_not_a_medical_matching_rule(value, expected):
    assert parse_gtin(value) == expected


def test_adapters_preserve_coordinates_and_inputs(tmp_path):
    sources = _sources(tmp_path)
    originals = {code: source.read_bytes() for code, source in sources.items()}
    for code, source in sources.items():
        manifest, snapshot = _prepare(code, source, tmp_path)
        parsed = read_manifest(manifest)
        assert parsed.upstream_sha256 == hashlib.sha256(originals[code]).hexdigest()
        assert source.read_bytes() == originals[code]
        rows = [json.loads(value) for value in snapshot.read_text(encoding="utf-8").splitlines()]
        assert parsed.row_count == len(rows)
        if code == "kg":
            assert (rows[0]["relation_name"], rows[0]["row_locator"]) == ("medications", "kg-01")
            assert rows[1]["raw"]["quantity"] == 12.5
        elif code == "ru":
            assert (rows[0]["row_locator"], rows[0]["external_id"]) == ("10", "1")
            assert rows[0]["raw"]["source_fields"] == {"prod_name": "Synthetic evidence"}
        else:
            assert (rows[0]["row_locator"], rows[0]["external_id"]) == ("0", "web-01")
            assert rows[1]["raw"]["barcode"] is None


def test_adapter_rejects_private_ru_tax_fields_and_sqlite_sidecars(tmp_path):
    sources = _sources(tmp_path)
    ru = sources["ru"]
    with closing(sqlite3.connect(ru)) as db, db:
        db.execute("UPDATE packages SET source_fields = ?", ('{"inn":"Synthetic private marker"}',))
    with pytest.raises(SnapshotError, match="unsafe_ru_source_fields"):
        _prepare("ru", ru, tmp_path)
    Path(str(sources["kg"]) + "-wal").touch()
    with pytest.raises(SnapshotError, match="sqlite_snapshot_has_sidecar"):
        _prepare("kg", sources["kg"], tmp_path)


@pytest.fixture
def closed_catalog(local_postgresql):
    owner, alembic, runtime = local_postgresql
    secret = os.environ.get("TIMED_TEST_STAGING_DATABASE_URL")
    if not secret:
        pytest.skip("Set TIMED_TEST_STAGING_DATABASE_URL for the dedicated catalog import login")
    operator = database_url(SecretStr(secret))
    api = database_url(runtime.database_url)
    assert (operator.host, operator.port, operator.database) == (api.host, api.port, api.database)
    assert operator.username != api.username
    command.upgrade(alembic, "head")
    try:
        with owner.begin() as connection:
            connection.execute(text("""
                INSERT INTO ingest.sources(code, origin, distribution)
                VALUES ('kg','Synthetic KG','restricted'),('ru','Synthetic RU','restricted'),
                       ('web','Synthetic Web','restricted')
            """))
        yield owner, alembic, StagingSettings(staging_database_url=secret)
    finally:
        command.downgrade(alembic, "base")


def test_catalog_projection_provenance_review_queue_and_replay(closed_catalog, tmp_path, monkeypatch):
    owner, _, settings = closed_catalog
    sources = _sources(tmp_path)
    ids = [UUID(load_snapshot(settings, *_prepare(code, sources[code], tmp_path))["import_id"]) for code in ("kg", "ru")]
    monkeypatch.setenv("TIMED_STAGING_DATABASE_URL", settings.staging_database_url.get_secret_value())
    web = sources["web"]
    cli = [sys.executable, "-m", "timed.ingest.catalog"]
    stage_web = subprocess.run([
        *cli, "stage", "--adapter", "web", "--input", str(web),
        "--sha256", hashlib.sha256(web.read_bytes()).hexdigest(),
        "--source-version", "synthetic-v1", "--fetched-at", OBSERVED_AT.isoformat(),
    ], check=True, capture_output=True, text=True)
    ids.append(UUID(json.loads(stage_web.stdout)["import_id"]))
    result = normalize_catalog(settings, ids, batch_size=1)
    assert result["review_groups"] == 1
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM catalog.products")) == 4
        assert connection.scalar(text("SELECT count(*) FROM catalog.packages")) == 5
        assert connection.scalar(text("SELECT count(*) FROM catalog.manufacturers")) == 3
        assert connection.scalar(text("SELECT count(*) FROM catalog.composition")) == 0
        assert connection.scalar(text("SELECT count(*) FROM catalog.reviewed_gtins")) == 0
        assert connection.execute(text("SELECT market FROM catalog.claims ORDER BY market")).scalars().all() == ["KG", "RU"]
        assert connection.scalar(text("SELECT count(DISTINCT package_id) FROM catalog.claims")) == 2
        revision = connection.scalar(text("SELECT revision FROM catalog.gtin_cases"))
        assert connection.scalar(text("SELECT count(*) FROM catalog.conflict_claims")) == 2
        evidence = connection.scalar(text("SELECT evidence FROM catalog.conflicts"))
        assert {"dosage", "manufacturer", "form"} <= set(evidence["different_fields"])
        assert "pack_quantity" not in evidence["different_fields"]
        assert evidence["manual_review"]
        kg = connection.execute(text("""
            SELECT dosage_method, secondary_quantity, field_map->'product'->>'record_id'
            FROM catalog.package_sources p JOIN ingest.records r ON r.id = p.record_id
            WHERE r.row_locator = 'kg-p1'
        """)).one()
        assert kg[:2] == ("label_parser", 12.5)
        assert kg[2] == str(connection.scalar(text("SELECT id FROM ingest.records WHERE row_locator='kg-01'")))
        ru = connection.execute(text("""
            SELECT dosage_text, dosage_normalized_by_source, primary_count_text, package_level, is_active
            FROM catalog.package_sources p JOIN ingest.records r ON r.id = p.record_id WHERE r.row_locator = '10'
        """)).one()
        assert ru == ("5 мг", "5 mg", "2 x 3", None, None)
        assert connection.scalar(text("""
            SELECT count(*) FROM catalog.registrations
            WHERE (country='KG' AND package_id IS NULL AND valid_to IS NOT NULL)
               OR (country='RU' AND package_id IS NOT NULL AND valid_to IS NULL AND is_active IS NULL)
        """)) == 2
        assert connection.scalar(text("SELECT count(*) FROM catalog.products WHERE kind='supplement'")) == 1
    retry_result = subprocess.run([
        *cli, "normalize", "--batch-size", "3",
        *(arg for import_id in reversed(ids) for arg in ("--import-id", str(import_id))),
    ], check=True, capture_output=True, text=True)
    retry = json.loads(retry_result.stdout)
    assert [item["processed"] for item in retry["imports"]] == [0, 0, 0]
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT revision FROM catalog.gtin_cases")) == revision
        assert connection.scalar(text("SELECT count(*) FROM catalog.conflicts")) == 1


def test_normalizer_commits_projection_and_staging_state_together(closed_catalog, tmp_path):
    owner, alembic, settings = closed_catalog
    kg = _sources(tmp_path)["kg"]
    import_id = UUID(load_snapshot(settings, *_prepare("kg", kg, tmp_path))["import_id"])
    with owner.begin() as connection:
        connection.exec_driver_sql("""
            CREATE FUNCTION ingest.fail_catalog_test() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF EXISTS (SELECT FROM ingest.records WHERE id = NEW.record_id AND row_locator='kg-p2') THEN
                    RAISE EXCEPTION 'synthetic failure';
                END IF;
                RETURN NEW;
            END $$;
            CREATE TRIGGER fail_catalog_test BEFORE UPDATE ON ingest.staging
                FOR EACH ROW EXECUTE FUNCTION ingest.fail_catalog_test();
        """, execution_options={"no_parameters": True})
    with pytest.raises(SnapshotError, match="catalog_batch_database_error"):
        normalize_catalog(settings, [import_id], batch_size=1)
    with owner.begin() as connection:
        assert connection.scalar(text("SELECT count(*) FROM catalog.packages")) == 1
        assert connection.scalar(text("SELECT count(*) FROM ingest.staging WHERE state='new'")) == 1
        connection.execute(text("DROP TRIGGER fail_catalog_test ON ingest.staging"))
        connection.execute(text("DROP FUNCTION ingest.fail_catalog_test()"))
    result = normalize_catalog(settings, [import_id], batch_size=2)
    assert result["imports"][0]["processed"] == 1
    command.downgrade(alembic, "0003_catalog_staging")
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM catalog.packages")) == 2
        assert not connection.scalar(text("""
            SELECT has_column_privilege('timed_import','ingest.staging','state','UPDATE')
        """))
