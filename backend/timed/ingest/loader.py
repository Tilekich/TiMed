import json
from collections.abc import Iterator
from contextlib import contextmanager
from decimal import Decimal
from itertools import islice
from pathlib import Path
from uuid import UUID

import psycopg
from pydantic import SecretStr, field_validator
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.pool import NullPool

from timed.config import DatabaseSettings, _validate_url, database_url
from timed.ingest.snapshot import Manifest, SnapshotError, read_manifest, records, verified_snapshot

_ROLE_CHECK = text("""
    SELECT current_user = session_user AND r.rolname <> 'timed_import'
       AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
                OR r.rolcreatedb OR r.rolreplication)
       AND pg_has_role(r.oid, 'timed_import', 'USAGE')
       AND NOT EXISTS (
           SELECT FROM pg_roles other_role
           WHERE other_role.oid <> r.oid AND other_role.rolname <> 'timed_import'
             AND pg_has_role(r.oid, other_role.oid, 'MEMBER')
       )
       AND NOT EXISTS (
           SELECT FROM pg_auth_members m WHERE m.member = r.oid AND m.admin_option
       )
       AND NOT has_schema_privilege(r.oid, 'ingest', 'CREATE')
    FROM pg_roles r WHERE r.rolname = session_user
""")

_INPUT_ROWS = """
    SELECT line_no, record_id, envelope->>'relation_name' AS relation_name,
           envelope->>'row_locator' AS row_locator, envelope->>'external_id' AS external_id,
           envelope->'raw' AS raw,
           encode(sha256(convert_to((envelope->'raw')::text, 'UTF8')), 'hex') AS raw_sha256
    FROM pg_temp.timed_staging_batch
"""


class StagingSettings(DatabaseSettings):
    staging_database_url: SecretStr

    validate_url = field_validator("staging_database_url")(_validate_url)


@contextmanager
def import_connection(settings: StagingSettings) -> Iterator[Connection]:
    engine = create_engine(
        database_url(settings.staging_database_url), poolclass=NullPool, hide_parameters=True,
        json_deserializer=lambda value: json.loads(value, parse_float=Decimal),
        connect_args={
            "connect_timeout": settings.connect_timeout_seconds,
            "options": "-c search_path=pg_catalog,pg_temp -c lock_timeout=10000 -c statement_timeout=120000",
        },
    )
    try:
        with engine.connect() as connection:
            with connection.begin():
                if not connection.scalar(_ROLE_CHECK):
                    raise SnapshotError("restricted_import_login_required")
            yield connection
    finally:
        engine.dispose()


class Progress:
    def __init__(self, snapshot_id: UUID, manifest: Manifest):
        self.snapshot_id = snapshot_id
        self.manifest = manifest

    def lock(self, connection: Connection) -> tuple[str, int, str]:
        row = connection.execute(text("""
            SELECT state, counts->'staging_loader' AS checkpoint
            FROM ingest.imports WHERE id = :id FOR UPDATE
        """), {"id": self.snapshot_id}).one()
        checkpoint = row.checkpoint
        if (
            not isinstance(checkpoint, dict)
            or checkpoint.get("expected_rows") != self.manifest.row_count
            or checkpoint.get("status") not in ("loading", "failed", "complete")
            or type(checkpoint.get("committed_rows")) is not int
            or not 0 <= checkpoint["committed_rows"] <= self.manifest.row_count
        ):
            raise SnapshotError("incompatible_checkpoint")
        return checkpoint["status"], checkpoint["committed_rows"], row.state

    def save(self, connection: Connection, committed: int, status: str, error: str | None = None) -> None:
        metadata = {"expected_rows": self.manifest.row_count, "committed_rows": committed, "status": status}
        if error is not None:
            metadata["last_error"] = error
        connection.execute(text("""
            UPDATE ingest.imports
            SET counts = jsonb_set(counts, '{staging_loader}', CAST(:metadata AS jsonb), true)
            WHERE id = :id
        """), {"id": self.snapshot_id, "metadata": json.dumps(metadata)})


def _open_import(connection: Connection, manifest: Manifest) -> Progress:
    source_id = connection.scalar(text("SELECT id FROM ingest.sources WHERE code = :code"), {
        "code": manifest.source_code,
    })
    if source_id is None:
        raise SnapshotError("source_not_registered")
    metadata = manifest.model_dump(include={"upstream_sha256", "published_on", "source_version", "fetched_at"})
    params = {
        "source": source_id, "digest": manifest.file_sha256, "parser": manifest.parser_version, **metadata,
    }
    snapshot_id = connection.scalar(text("""
        INSERT INTO ingest.imports(source_id, file_sha256, parser_version,
                                   upstream_sha256, published_on, source_version, fetched_at)
        VALUES (:source, :digest, :parser, :upstream_sha256, :published_on, :source_version, :fetched_at)
        ON CONFLICT (source_id, file_sha256, parser_version) DO NOTHING
        RETURNING id
    """), params)
    if snapshot_id is not None:
        progress = Progress(snapshot_id, manifest)
        progress.save(connection, 0, "loading")
        return progress

    previous = connection.execute(text("""
        SELECT id, upstream_sha256, published_on, source_version, fetched_at
        FROM ingest.imports
        WHERE source_id = :source AND file_sha256 = :digest AND parser_version = :parser
        FOR UPDATE
    """), params).mappings().one()
    if any(previous[field] != value for field, value in metadata.items()):
        raise SnapshotError("manifest_metadata_mismatch")
    progress = Progress(previous["id"], manifest)
    progress.lock(connection)
    return progress


def _load_batch(connection: Connection, progress: Progress, batch: list[tuple[int, UUID, str]]) -> int:
    status, committed, import_state = progress.lock(connection)
    start, stop = batch[0][0], batch[-1][0]
    if committed < start - 1 or (stop > committed and (import_state != "staging" or status == "complete")):
        raise SnapshotError("import_not_writable")
    connection.exec_driver_sql("""
        CREATE TEMP TABLE timed_staging_batch (
            line_no bigint PRIMARY KEY, record_id uuid NOT NULL, envelope jsonb NOT NULL
        ) ON COMMIT DROP
    """)
    with connection.connection.driver_connection.cursor() as cursor:
        with cursor.copy("COPY pg_temp.timed_staging_batch FROM STDIN") as copy:
            for record in batch:
                copy.write_row(record)

    params = {"id": progress.snapshot_id, "committed": committed}
    if connection.scalar(text(f"""
        SELECT EXISTS (
            SELECT FROM ({_INPUT_ROWS}) incoming
            GROUP BY incoming.relation_name, incoming.row_locator HAVING count(*) > 1
        )
    """)):
        raise SnapshotError("duplicate_record_coordinate")
    if connection.scalar(text(f"""
        SELECT EXISTS (
            SELECT FROM ({_INPUT_ROWS}) incoming
            LEFT JOIN ingest.records r ON r.import_id = :id
                 AND r.relation_name = incoming.relation_name AND r.row_locator = incoming.row_locator
            LEFT JOIN ingest.staging s ON s.record_id = r.id
            WHERE incoming.line_no <= :committed AND (
                s.record_id IS NULL OR r.id IS DISTINCT FROM incoming.record_id
                OR r.raw_sha256 IS DISTINCT FROM incoming.raw_sha256
                OR r.external_id IS DISTINCT FROM incoming.external_id
            )
        )
    """), params):
        raise SnapshotError("record_replay_mismatch")

    if stop > committed:
        if connection.scalar(text(f"""
            SELECT EXISTS (
                SELECT FROM ({_INPUT_ROWS}) incoming
                JOIN ingest.records r ON r.import_id = :id
                     AND r.relation_name = incoming.relation_name AND r.row_locator = incoming.row_locator
                WHERE incoming.line_no > :committed
            )
        """), params):
            raise SnapshotError("duplicate_record_coordinate")
        connection.execute(text(f"""
            WITH incoming AS ({_INPUT_ROWS}), inserted AS (
                INSERT INTO ingest.records(id, import_id, relation_name, row_locator, external_id, raw, raw_sha256)
                SELECT record_id, :id, relation_name, row_locator, external_id, raw, raw_sha256
                FROM incoming WHERE line_no > :committed ORDER BY line_no
                RETURNING id
            )
            INSERT INTO ingest.staging(record_id) SELECT id FROM inserted
        """), params)
        progress.save(connection, stop, "loading")
        return stop - committed
    return 0


def _finish(connection: Connection, progress: Progress) -> None:
    status, committed, state = progress.lock(connection)
    total = connection.execute(text("""
        SELECT count(*), count(s.record_id)
        FROM ingest.records r LEFT JOIN ingest.staging s ON s.record_id = r.id
        WHERE r.import_id = :id
    """), {"id": progress.snapshot_id}).one()
    if committed != progress.manifest.row_count or total != (committed, committed):
        raise SnapshotError("staging_count_mismatch")
    if status != "complete":
        if state != "staging":
            raise SnapshotError("import_not_writable")
        progress.save(connection, committed, "complete")


def load_snapshot(
    settings: StagingSettings, manifest_path: Path, snapshot_path: Path, *, batch_size: int = 128,
) -> dict[str, str | int]:
    if not 1 <= batch_size <= 256:
        raise SnapshotError("invalid_batch_size")
    manifest = read_manifest(manifest_path)
    with verified_snapshot(snapshot_path, manifest.file_sha256) as snapshot, import_connection(settings) as connection:
        with connection.begin():
            progress = _open_import(connection, manifest)
            _, seen_checkpoint, _ = progress.lock(connection)
        inserted = 0
        try:
            source = records(snapshot, manifest)
            while batch := list(islice(source, batch_size)):
                with connection.begin():
                    inserted += _load_batch(connection, progress, batch)
                seen_checkpoint = max(seen_checkpoint, batch[-1][0])
            with connection.begin():
                _finish(connection, progress)
        except (SnapshotError, SQLAlchemyError, psycopg.Error) as error:
            code = str(error) if isinstance(error, SnapshotError) else "batch_database_error"
            with connection.begin():
                status, committed, state = progress.lock(connection)
                if status != "complete" and state == "staging" and committed == seen_checkpoint:
                    progress.save(connection, committed, "failed", code)
            raise SnapshotError(code) from None
    return {"import_id": str(progress.snapshot_id), "rows": manifest.row_count, "inserted": inserted}
