import hashlib
import json
import sqlite3
from collections.abc import Iterator
from contextlib import closing
from datetime import date, datetime
from pathlib import Path

from timed.ingest.snapshot import MAX_LINE_BYTES, Manifest, SnapshotError, _reject_constant, _unique_keys

# The source code and parser version together select the known mapping at normalization.
ADAPTERS = {"kg": "kg-sqlite-v1", "ru": "ru-sqlite-v1", "web": "web-json-v1"}
RELATIONS = {"kg": ("medications", "packages", "documents"), "ru": ("packages",), "web": ("medications",)}
KG_FIELDS = {
    "medications": frozenset((
        "id", "brand_name_ru", "brand_name_en", "brand_name_kg", "brand_name", "inn", "drug_form",
        "manufacturer", "country", "registration_number", "registration_date",
        "registration_expiration_date", "shelf_life_months", "selling_condition", "is_active",
        "source_url", "fetched_at",
    )),
    "packages": frozenset((
        "id", "medication_id", "gtin", "gtin_key", "full_brand_name", "dosage_raw", "quantity",
        "package_type", "volume", "is_active",
    )),
    "documents": frozenset(("id", "medication_id", "document_type", "document_url")),
}
RU_FIELDS = frozenset((
    "id", "snapshot_id", "source_record_number", "gtin_raw", "gtin14", "brand_name", "inn",
    "inn_normalized", "label_name", "registration_jurisdiction", "registration_number",
    "registration_date_raw", "registration_holder", "esklp_status", "dosage_raw",
    "dosage_normalized_by_source", "drug_form", "manufacturer", "manufacturing_country_raw",
    "primary_package_type", "primary_package_description", "primary_package_count_raw",
    "primary_package_size_raw", "substance_unit_raw", "completeness_raw", "gtin_package_level",
    "source_fields",
))
WEB_FIELDS = frozenset((
    "id", "name", "aliases", "barcode", "brand", "category", "dosage", "form", "manufacturer",
    "packSize", "qrCode", "source",
))


def _sha256(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _sqlite_rows(connection: sqlite3.Connection, adapter: str) -> Iterator[dict]:
    for relation in RELATIONS[adapter]:
        required = KG_FIELDS[relation] if adapter == "kg" else RU_FIELDS
        columns = {row[1] for row in connection.execute("SELECT * FROM pragma_table_info(?)", (relation,))}
        if columns != required:
            raise SnapshotError("unsupported_sqlite_schema")
        if adapter == "ru":
            passports = connection.execute("SELECT id FROM source_snapshots LIMIT 2").fetchall()
            if len(passports) != 1:
                raise SnapshotError("expected_single_ru_snapshot")
            # A coordinate in the upstream CSV is more useful than the local autoincrement id.
            order = "source_record_number, id"
        else:
            order = "id"
        for row in connection.execute(f"SELECT * FROM {relation} ORDER BY {order}"):
            raw = dict(row)
            if adapter == "ru":
                if raw["snapshot_id"] != passports[0]["id"] or type(raw["source_record_number"]) is not int:
                    raise SnapshotError("invalid_ru_snapshot_coordinate")
                fields = json.loads(
                    raw["source_fields"], object_pairs_hook=_unique_keys, parse_constant=_reject_constant,
                )
                if not isinstance(fields, dict) or any(key.strip().casefold() == "inn" for key in fields):
                    raise SnapshotError("unsafe_ru_source_fields")
                if any(value is not None and not isinstance(value, str) for value in fields.values()):
                    raise SnapshotError("unsupported_ru_source_fields")
                raw["source_fields"] = fields
                locator = str(raw["source_record_number"])
            else:
                locator = raw["id"]
            if not isinstance(locator, str) or not locator.strip():
                raise SnapshotError("invalid_source_coordinate")
            yield {"relation_name": relation, "row_locator": locator, "external_id": str(raw["id"]), "raw": raw}


def _web_rows(path: Path) -> Iterator[bytes]:
    # Only the small static Web catalog uses a JSON array. Retain each object's numeric lexemes.
    with path.open("rb") as source:
        payload = source.read(32 * 1024 * 1024 + 1)
    if len(payload) > 32 * 1024 * 1024:
        raise SnapshotError("web_catalog_too_large")
    array = payload.decode("utf-8-sig").strip()
    if not array.startswith("["):
        raise SnapshotError("invalid_web_catalog")
    decoder = json.JSONDecoder(object_pairs_hook=_unique_keys, parse_constant=_reject_constant)
    offset, position, after_comma = 1, 0, False
    while True:
        while offset < len(array) and array[offset].isspace():
            offset += 1
        if offset >= len(array):
            raise SnapshotError("invalid_web_catalog")
        if array[offset] == "]" and offset == len(array) - 1 and not after_comma:
            return
        raw, end = decoder.raw_decode(array, offset)
        if not isinstance(raw, dict) or set(raw) - WEB_FIELDS or not isinstance(raw.get("id"), str):
            raise SnapshotError("unsupported_web_record")
        head = {"relation_name": "medications", "row_locator": str(position), "external_id": raw["id"]}
        # Compact whitespace outside strings without decoding the numbers through binary float.
        compact = _compact_json(array[offset:end])
        yield (json.dumps(head, ensure_ascii=False)[:-1] + ',"raw":' + compact + "}\n").encode()
        offset = end
        position += 1
        while offset < len(array) and array[offset].isspace():
            offset += 1
        if offset >= len(array) or array[offset] not in ",]":
            raise SnapshotError("invalid_web_catalog")
        after_comma = array[offset] == ","
        if after_comma:
            offset += 1


def _compact_json(value: str) -> str:
    """Remove formatting newlines while preserving string and number tokens."""
    chars = []
    quoted = escaped = False
    for char in value:
        if quoted:
            chars.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
        elif char == '"':
            quoted = True
            chars.append(char)
        elif char not in " \r\n\t":
            chars.append(char)
    return "".join(chars)


def prepare_snapshot(
    adapter: str, source: Path, output: Path, *, checksum: str, source_version: str,
    fetched_at: datetime, published_on: date | None = None,
) -> tuple[Path, Path]:
    """Prepare the existing staging format; the source is never opened for writing."""
    if _sha256(source) != checksum:
        raise SnapshotError("source_checksum_mismatch")
    snapshot = output / "snapshot.ndjson"
    manifest_file = output / "manifest.json"
    count = 0
    digest = hashlib.sha256()

    def write(rows: Iterator[bytes]) -> None:
        nonlocal count
        with snapshot.open("xb") as target:
            for line in rows:
                if len(line) > MAX_LINE_BYTES:
                    raise SnapshotError("record_too_large")
                digest.update(line)
                target.write(line)
                count += 1

    try:
        if adapter == "web":
            write(_web_rows(source))
        else:
            if any(Path(f"{source}{suffix}").exists() for suffix in ("-wal", "-journal")):
                raise SnapshotError("sqlite_snapshot_has_sidecar")
            with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA query_only=ON")
                write(
                    (json.dumps(row, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode()
                    for row in _sqlite_rows(db, adapter)
                )
        if _sha256(source) != checksum:
            raise SnapshotError("source_changed_during_export")
        manifest = Manifest(
            format_version=1, source_code=adapter, parser_version=ADAPTERS[adapter],
            file_sha256=digest.hexdigest(), row_count=count, upstream_sha256=checksum,
            source_version=source_version, fetched_at=fetched_at, published_on=published_on,
        )
        with manifest_file.open("x", encoding="utf-8") as target:
            target.write(manifest.model_dump_json())
    except (sqlite3.Error, ValueError, TypeError, RecursionError):
        raise SnapshotError("invalid_source_snapshot") from None
    return manifest_file, snapshot
