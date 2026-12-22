import hashlib
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from alembic import command
from pydantic import SecretStr
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.pool import NullPool

from timed.config import database_url
from timed.ingest.loader import SnapshotError, StagingSettings, load_snapshot
from timed.ingest.snapshot import read_manifest, records, verified_snapshot


def _row(locator: str) -> str:
    return (
        f'{{"relation_name":"synthetic_fixture","row_locator":"{locator}","external_id":"",'
        '"raw":{"name":"Synthetic fixture","amount":0.123456789012345678901234567890,"blank":"","value":null}}'
    )


def _files(directory: Path, rows: list[str]) -> tuple[Path, Path]:
    payload = "".join(row + "\n" for row in rows).encode("utf-8")
    snapshot = directory / "fixture.ndjson"
    snapshot.write_bytes(payload)
    manifest = directory / "manifest.json"
    manifest.write_text(json.dumps({
        "format_version": 1, "source_code": "synthetic", "parser_version": "raw-test-v1",
        "file_sha256": hashlib.sha256(payload).hexdigest(), "row_count": len(rows),
        "fetched_at": "2026-12-22T00:00:00+00:00", "source_version": "synthetic-v1",
    }), encoding="utf-8")
    return manifest, snapshot


@pytest.fixture
def staging(local_postgresql):
    owner, alembic, runtime = local_postgresql
    secret = os.environ.get("TIMED_TEST_STAGING_DATABASE_URL")
    if not secret:
        pytest.skip("Set TIMED_TEST_STAGING_DATABASE_URL for the dedicated import login")

    importer = database_url(SecretStr(secret))
    app = database_url(runtime.database_url)
    assert (importer.host, importer.port, importer.database) == (app.host, app.port, app.database)
    assert importer.username != app.username
    command.upgrade(alembic, "head")
    try:
        with owner.begin() as connection:
            connection.execute(text("""
                INSERT INTO ingest.sources(code, origin, distribution)
                VALUES ('synthetic', 'Local test fixture', 'restricted')
            """))
        yield owner, alembic, app, StagingSettings(staging_database_url=secret)
    finally:
        command.downgrade(alembic, "base")


def test_snapshot_checksum_and_duplicate_keys(tmp_path):
    manifest_file, snapshot = _files(tmp_path, ['{"relation_name":"t","row_locator":"1","raw":{"a":1,"a":2}}'])
    manifest = read_manifest(manifest_file)
    with verified_snapshot(snapshot, manifest.file_sha256) as verified:
        with pytest.raises(SnapshotError, match="invalid_record_json"):
            list(records(verified, manifest))
    snapshot.write_bytes(b"changed")
    with pytest.raises(SnapshotError, match="file_checksum_mismatch"):
        with verified_snapshot(snapshot, manifest.file_sha256):
            pytest.fail("Unverified data must not reach the loader")


def test_cli_retry_exact_numbers_and_no_public_access(staging, tmp_path, monkeypatch):
    owner, _, runtime, settings = staging
    manifest, snapshot = _files(tmp_path, [_row("A"), _row("B"), _row("C")])
    monkeypatch.setenv("TIMED_STAGING_DATABASE_URL", settings.staging_database_url.get_secret_value())
    args = [sys.executable, "-m", "timed.ingest", "--manifest", str(manifest), "--snapshot", str(snapshot)]
    result = subprocess.run([*args, "--batch-size", "1"], capture_output=True, text=True, check=True)
    first = json.loads(result.stdout)
    replay = load_snapshot(settings, manifest, snapshot, batch_size=2)
    assert first == {**replay, "inserted": 3}
    assert replay["inserted"] == 0

    with owner.connect() as connection:
        rows = connection.execute(text("""
            SELECT r.raw->>'amount', r.raw->'value' = 'null'::jsonb, r.raw->>'blank',
                   r.external_id, r.raw_sha256, s.state
            FROM ingest.records r JOIN ingest.staging s ON s.record_id = r.id
        """)).all()
        assert len(rows) == 3
        assert all(row[:4] == ("0.123456789012345678901234567890", True, "", "") for row in rows)
        assert len({row[4] for row in rows}) == 1
        assert {row[5] for row in rows} == {"new"}
        assert connection.execute(text("""
            SELECT state, counts->'staging_loader'->>'status' FROM ingest.imports
        """)).one() == ("staging", "complete")
        assert connection.scalar(text("SELECT count(*) FROM catalog.packages")) == 0
    api = create_engine(runtime, poolclass=NullPool)
    try:
        with api.connect() as connection:
            with pytest.raises(DBAPIError) as denied_review:
                connection.execute(text("SELECT * FROM catalog.reviewed_gtins"))
            assert denied_review.value.orig.sqlstate == "42501"
            connection.rollback()
            with pytest.raises(DBAPIError) as denied:
                connection.execute(text("SELECT raw FROM ingest.records"))
            assert denied.value.orig.sqlstate == "42501"
    finally:
        api.dispose()

    snapshot.write_bytes(b"synthetic sensitive diagnostic marker")
    rejected = subprocess.run(args, capture_output=True, text=True)
    assert rejected.returncode == 1
    assert rejected.stdout == ""
    assert rejected.stderr.strip() == "file_checksum_mismatch"


def test_batch_rollback_and_resume_with_different_batch_size(staging, tmp_path):
    owner, _, _, settings = staging
    manifest, snapshot = _files(tmp_path, [_row("A"), _row("B"), _row("C")])
    with owner.begin() as connection:
        connection.exec_driver_sql("""
            CREATE FUNCTION ingest.reject_synthetic_batch() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF EXISTS (SELECT FROM ingest.records WHERE id = NEW.record_id AND row_locator = 'B') THEN
                RAISE EXCEPTION 'synthetic test fault';
              END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER reject_synthetic_batch BEFORE INSERT ON ingest.staging
            FOR EACH ROW EXECUTE FUNCTION ingest.reject_synthetic_batch();
        """, execution_options={"no_parameters": True})

    with pytest.raises(SnapshotError, match="batch_database_error"):
        load_snapshot(settings, manifest, snapshot, batch_size=1)
    with owner.begin() as connection:
        first_id = connection.scalar(text("SELECT id FROM ingest.records WHERE row_locator = 'A'"))
        assert first_id is not None
        assert connection.scalar(text("SELECT count(*) FROM ingest.records")) == 1
        assert connection.scalar(text("SELECT count(*) FROM ingest.staging")) == 1
        assert connection.scalar(text("SELECT counts->'staging_loader' FROM ingest.imports")) == {
            "committed_rows": 1, "expected_rows": 3, "status": "failed", "last_error": "batch_database_error",
        }
        connection.execute(text("DROP TRIGGER reject_synthetic_batch ON ingest.staging"))
        connection.execute(text("DROP FUNCTION ingest.reject_synthetic_batch()"))

    result = load_snapshot(settings, manifest, snapshot, batch_size=2)
    assert (result["rows"], result["inserted"]) == (3, 2)
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT id FROM ingest.records WHERE row_locator = 'A'")) == first_id
        assert connection.scalar(text("SELECT count(*) FROM ingest.staging")) == 3


def test_concurrent_imports_share_a_checkpoint(staging, tmp_path):
    owner, _, _, settings = staging
    manifest, snapshot = _files(tmp_path, [_row(str(index)) for index in range(7)])
    with ThreadPoolExecutor(max_workers=2) as pool:
        a = pool.submit(load_snapshot, settings, manifest, snapshot, batch_size=2)
        b = pool.submit(load_snapshot, settings, manifest, snapshot, batch_size=3)
        first, second = a.result(), b.result()
    assert first["import_id"] == second["import_id"]
    assert first["inserted"] + second["inserted"] == 7
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM ingest.imports")) == 1
        assert connection.scalar(text("SELECT count(*) FROM ingest.records")) == 7
        assert connection.scalar(text("SELECT count(*) FROM ingest.staging")) == 7


def test_duplicate_source_coordinate_and_loader_role_boundary(staging, tmp_path):
    owner, alembic, _, settings = staging
    manifest, snapshot = _files(tmp_path, [_row("same"), _row("same")])
    with pytest.raises(SnapshotError, match="restricted_import_login_required"):
        load_snapshot(
            StagingSettings(staging_database_url=os.environ["TIMED_TEST_DATABASE_URL"]),
            manifest, snapshot,
        )
    with pytest.raises(SnapshotError, match="duplicate_record_coordinate"):
        load_snapshot(settings, manifest, snapshot, batch_size=1)
    with owner.connect() as connection:
        assert connection.scalar(text("SELECT count(*) FROM ingest.records")) == 1
    importer = create_engine(database_url(settings.staging_database_url), poolclass=NullPool, hide_parameters=True)
    try:
        with importer.connect() as connection:
            with pytest.raises(DBAPIError) as denied:
                connection.execute(text("UPDATE ingest.imports SET state = 'checked'"))
            assert denied.value.orig.sqlstate == "42501"
        command.downgrade(alembic, "0002_authentication")
        with importer.connect() as connection:
            assert not connection.scalar(text("""
                SELECT has_column_privilege(current_user, 'ingest.imports', 'counts', 'UPDATE')
            """))
        command.upgrade(alembic, "head")
    finally:
        importer.dispose()


def _backup_command(executable: Path, url, *options: str) -> None:
    environment = dict(os.environ, PGPASSWORD=url.password, PGSSLMODE=url.query["sslmode"])
    result = subprocess.run([
        str(executable), "--no-password", "-h", url.host, "-p", str(url.port),
        "-U", url.username, "-d", url.database, *options,
    ], capture_output=True, text=True, env=environment)
    assert result.returncode == 0, f"{executable.name} failed on the synthetic database: {result.stderr}"


def test_postgresql_backup_restore_and_replay(staging, tmp_path, monkeypatch):
    owner, alembic, _, settings = staging
    tools = os.environ.get("TIMED_TEST_PG_BIN")
    restore = os.environ.get("TIMED_TEST_RESTORE_DATABASE_URL")
    if not tools and not restore:
        pytest.skip("Set TIMED_TEST_PG_BIN and TIMED_TEST_RESTORE_DATABASE_URL for backup/restore")
    assert tools and restore
    target = database_url(SecretStr(restore))
    assert target.database.startswith("timed_test_") and target.database != owner.url.database
    assert (target.host, target.port, target.username) == (owner.url.host, owner.url.port, owner.url.username)
    assert target.query["sslmode"] == owner.url.query["sslmode"] == "disable"
    restored = create_engine(target, poolclass=NullPool, hide_parameters=True)
    try:
        with restored.connect() as connection:
            assert not connection.scalar(text("""
                SELECT EXISTS (SELECT FROM pg_namespace
                               WHERE nspname IN ('app', 'sync', 'catalog', 'ingest', 'auth', 'catalog_api'))
            """))
            if connection.scalar(text("SELECT to_regclass('public.alembic_version')")):
                assert not connection.scalar(text("SELECT version_num FROM public.alembic_version"))
                connection.rollback()
                with connection.begin():
                    connection.execute(text("DROP TABLE public.alembic_version"))

        manifest, snapshot = _files(tmp_path, [_row("one"), _row("two")])
        first = load_snapshot(settings, manifest, snapshot)
        archive = tmp_path / "synthetic.dump"
        executable = ".exe" if os.name == "nt" else ""
        _backup_command(Path(tools) / ("pg_dump" + executable), owner.url, "-Fc", "-f", str(archive))
        _backup_command(
            Path(tools) / ("pg_restore" + executable), target,
            "--exit-on-error", "--single-transaction", "--no-owner", str(archive),
        )
        with monkeypatch.context() as env:
            env.setenv("TIMED_MIGRATION_DATABASE_URL", restore)
            try:
                restored_loader = StagingSettings(staging_database_url=make_url(
                    settings.staging_database_url.get_secret_value(),
                ).set(database=target.database).render_as_string(hide_password=False))
                assert load_snapshot(restored_loader, manifest, snapshot) == {**first, "inserted": 0}
                query = text("SELECT id, raw_sha256, raw::text FROM ingest.records ORDER BY id")
                with owner.connect() as original, restored.connect() as copy:
                    assert original.execute(query).all() == copy.execute(query).all()
                    assert copy.scalar(text("SELECT count(*) FROM catalog.reviewed_gtins")) == 0
            finally:
                command.downgrade(alembic, "base")
    finally:
        restored.dispose()
