import hashlib
import json
from collections import defaultdict
from collections.abc import Iterable
from itertools import groupby
from uuid import UUID, uuid5

from sqlalchemy import MetaData, Table, bindparam, text
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.engine import Connection
from sqlalchemy.exc import SQLAlchemyError

from timed.ingest.adapters import ADAPTERS, RELATIONS
from timed.ingest.loader import StagingSettings, import_connection
from timed.ingest.projection import VERSION, project
from timed.ingest.snapshot import SnapshotError

_TABLES = (
    "forms", "manufacturers", "products", "trade_names", "packages", "package_sources",
    "package_makers", "registrations", "gtin_cases", "claims", "conflicts", "conflict_claims",
)
_CONFLICT_VERSION = "catalog-v1-lexical"
_CONFLICT_NAMESPACE = UUID("ea450175-09f9-477f-acee-bab3377ab7b9")
_REPLAYABLE_INSERTS = {"forms", "manufacturers", "gtin_cases", "conflicts", "conflict_claims"}
_WRITE_RESULT = text("""
    UPDATE ingest.staging SET parsed = :parsed, issues = :issues, state = :state
    WHERE record_id = :id AND state = 'new'
""").bindparams(bindparam("parsed", type_=JSONB), bindparam("issues", type_=JSONB))


def _lock_import(connection: Connection, import_id: UUID):
    row = connection.execute(text("""
        SELECT s.code, i.parser_version, i.state,
               i.counts->'staging_loader' AS loader, i.counts->'catalog_normalizer' AS normalizer
        FROM ingest.imports i JOIN ingest.sources s ON s.id = i.source_id
        WHERE i.id = :id FOR UPDATE OF i
    """), {"id": import_id}).mappings().one_or_none()
    if row is None:
        raise SnapshotError("catalog_import_not_found")
    if (
        row["state"] != "staging" or not isinstance(row["loader"], dict)
        or row["loader"].get("status") != "complete"
    ):
        raise SnapshotError("catalog_requires_complete_unsealed_staging")
    if ADAPTERS.get(row["code"]) != row["parser_version"]:
        raise SnapshotError("unsupported_catalog_adapter")
    return row


def _save_summary(connection: Connection, import_id: UUID, summary: dict) -> None:
    connection.execute(text("""
        UPDATE ingest.imports
        SET counts = jsonb_set(counts, '{catalog_normalizer}', :summary, true)
        WHERE id = :id
    """).bindparams(bindparam("summary", type_=JSONB)), {"id": import_id, "summary": summary})


def _batch(connection: Connection, import_id: UUID, relation: str, after: str, limit: int):
    return connection.execute(text("""
        SELECT r.id, r.row_locator, r.raw, p.id AS parent_id, p.raw AS parent_raw,
               parent_stage.parsed->>'product_id' AS parent_product_id
        FROM ingest.records r JOIN ingest.staging s ON s.record_id = r.id
        LEFT JOIN ingest.records p ON p.import_id = r.import_id AND p.relation_name = 'medications'
            AND r.relation_name = 'packages' AND p.row_locator = r.raw->>'medication_id'
        LEFT JOIN ingest.staging parent_stage ON parent_stage.record_id = p.id
        WHERE r.import_id = :id AND r.relation_name = :relation AND r.row_locator > :after AND s.state = 'new'
        ORDER BY r.row_locator LIMIT :limit FOR UPDATE OF s
    """), {"id": import_id, "relation": relation, "after": after, "limit": limit}).mappings().all()


def _write_entities(connection: Connection, tables: dict, entities: dict[str, list[dict]]) -> None:
    for name, table in tables.items():
        values = entities.get(name)
        if not values:
            continue
        # Keep acquisition order of the global GTIN case locks consistent between imports.
        if name in {"gtin_cases", "claims", "conflicts", "conflict_claims"}:
            values.sort(key=lambda row: row["gtin"])
        for offset in range(0, len(values), 512):
            statement = insert(table).values(values[offset:offset + 512])
            if name in _REPLAYABLE_INSERTS:
                statement = statement.on_conflict_do_nothing()
            connection.execute(statement)


def _finish(connection: Connection, import_id: UUID, expected: int) -> dict:
    states = dict(connection.execute(text("""
        SELECT s.state, count(*) FROM ingest.records r
        JOIN ingest.staging s ON s.record_id = r.id WHERE r.import_id = :id
        GROUP BY s.state
    """), {"id": import_id}).all())
    if set(states) - {"linked", "quarantine"} or sum(states.values()) != expected:
        raise SnapshotError("catalog_normalization_count_mismatch")
    summary = {
        "version": VERSION, "status": "complete", "rows": expected,
        "linked": states.get("linked", 0), "quarantine": states.get("quarantine", 0),
    }
    return summary


def _normalize_import(connection: Connection, tables: dict, import_id: UUID, batch_size: int) -> dict:
    with connection.begin():
        row = _lock_import(connection, import_id)
        source, expected = row["code"], row["loader"]["expected_rows"]
        previous = row["normalizer"]
        if previous is not None and (not isinstance(previous, dict) or previous.get("version") != VERSION):
            raise SnapshotError("catalog_normalization_version_mismatch")
    processed = 0
    try:
        for relation in RELATIONS[source]:
            after = ""
            while True:
                with connection.begin():
                    _lock_import(connection, import_id)
                    batch = _batch(connection, import_id, relation, after, batch_size)
                    if not batch:
                        break
                    entities = defaultdict(list)
                    results = []
                    for item in batch:
                        projection = project(source, relation, item)
                        for name, values in projection.entities.items():
                            entities[name].extend(values)
                        results.append({
                            "id": projection.record_id, "parsed": projection.parsed,
                            "issues": projection.issues, "state": projection.state,
                        })
                    _write_entities(connection, tables, entities)
                    connection.execute(_WRITE_RESULT, results)
                after = batch[-1]["row_locator"]
                processed += len(batch)
        with connection.begin():
            row = _lock_import(connection, import_id)
            summary = _finish(connection, import_id, expected)
            if row["normalizer"] != summary:
                _save_summary(connection, import_id, summary)
    except (SnapshotError, SQLAlchemyError) as error:
        code = str(error) if isinstance(error, SnapshotError) else "catalog_batch_database_error"
        with connection.begin():
            row = _lock_import(connection, import_id)
            if (row["normalizer"] or {}).get("status") != "complete":
                _save_summary(connection, import_id, {"version": VERSION, "status": "failed", "last_error": code})
        raise SnapshotError(code) from None
    return {"id": str(import_id), "processed": processed, **summary}


def _conflicts(connection: Connection, tables: dict, imports: list[UUID]) -> int:
    for import_id in imports:
        if (_lock_import(connection, import_id)["normalizer"] or {}).get("status") != "complete":
            raise SnapshotError("catalog_review_queue_requires_normalized_imports")
    candidates = connection.execute(text("""
        WITH evidence AS (
            SELECT c.id, c.gtin, c.market, s.parsed->'comparison' AS comparison
            FROM catalog.claims c JOIN ingest.records r ON r.id = c.record_id
            JOIN ingest.staging s ON s.record_id = c.record_id
            WHERE r.import_id = ANY(CAST(:imports AS uuid[]))
        ), repeated AS (
            SELECT gtin FROM evidence GROUP BY gtin HAVING count(*) > 1
        )
        SELECT e.* FROM evidence e JOIN repeated USING (gtin) ORDER BY e.gtin, e.id
    """), {"imports": imports}).mappings()
    entities = defaultdict(list)
    for gtin, group in groupby(candidates, key=lambda item: item["gtin"]):
        members = list(group)
        observations = [row["comparison"] for row in members]
        markets = {row["market"] for row in members}
        fields = sorted({
            key for observation in observations for key in observation
            if len(markets) == 1 or key not in {"pack_quantity", "pack_size"}
        })
        differences, incomplete = [], []
        for field in fields:
            values = {observation.get(field) for observation in observations}
            if len(values - {None}) > 1:
                differences.append(field)
            if None in values:
                incomplete.append(field)
        category = "lexical_difference" if differences else "ambiguous"
        fingerprint = hashlib.sha256(json.dumps(
            [[str(row["id"]), row["comparison"]] for row in members], sort_keys=True, separators=(",", ":"),
        ).encode()).hexdigest()
        conflict = uuid5(_CONFLICT_NAMESPACE, f"{_CONFLICT_VERSION}:{gtin}:{fingerprint}")
        entities["conflicts"].append({
            "id": conflict, "gtin": gtin, "category": category, "analysis_version": _CONFLICT_VERSION,
            "snapshot_fingerprint": fingerprint, "evidence": {
                "different_fields": differences, "incomplete_fields": incomplete,
                "raw_package_scopes_differ": len(markets) > 1, "manual_review": True,
            },
        })
        entities["conflict_claims"].extend(
            {"gtin": gtin, "conflict_id": conflict, "market": row["market"], "claim_id": row["id"]}
            for row in members
        )
    _write_entities(connection, tables, entities)
    return len(entities["conflicts"])


def normalize_catalog(settings: StagingSettings, import_ids: Iterable[UUID], *, batch_size: int = 512) -> dict:
    requested = sorted(set(import_ids))
    if not requested or not 1 <= batch_size <= 1024:
        raise SnapshotError("invalid_normalization_arguments")
    with import_connection(settings) as connection:
        with connection.begin():
            metadata = MetaData()
            tables = {
                name: Table(name, metadata, schema="catalog", autoload_with=connection,
                            resolve_fks=False)
                for name in _TABLES
            }
        summaries = [_normalize_import(connection, tables, import_id, batch_size) for import_id in requested]
        with connection.begin():
            queued = _conflicts(connection, tables, requested)
    return {"imports": summaries, "review_groups": queued}
