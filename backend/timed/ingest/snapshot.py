import hashlib
import json
import re
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryFile
from typing import Annotated, BinaryIO, Literal
from uuid import UUID, uuid5

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints

Digest = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
Label = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9._-]{1,128}$")]
RECORD_NAMESPACE = UUID("35f5ffd4-86a2-47d9-82d6-342e90cf1357")
MAX_LINE_BYTES = 256 * 1024
MAX_MANIFEST_BYTES = 16 * 1024


class SnapshotError(Exception):
    """An operator-facing error code without any source data."""


class Manifest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    format_version: Literal[1]
    source_code: Label
    parser_version: Label
    file_sha256: Digest
    row_count: int = Field(strict=True, ge=0, le=2**63 - 1)
    fetched_at: AwareDatetime
    upstream_sha256: Digest | None = None
    published_on: date | None = None
    source_version: Label | None = None


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("duplicate JSON key")
        obj[key] = value
    return obj


def _reject_constant(_value: str) -> None:
    raise ValueError("non-JSON numeric constant")


def read_manifest(path: Path) -> Manifest:
    try:
        with path.open("rb") as source:
            content = source.read(MAX_MANIFEST_BYTES + 1)
        if len(content) > MAX_MANIFEST_BYTES:
            raise ValueError()
        return Manifest.model_validate(json.loads(content.decode("utf-8"), object_pairs_hook=_unique_keys))
    except (ValueError, RecursionError):
        raise SnapshotError("invalid_manifest") from None


@contextmanager
def verified_snapshot(path: Path, expected_sha256: str) -> Iterator[BinaryIO]:
    # Use the same verified bytes for every batch, even if the original file changes.
    with path.open("rb") as source, TemporaryFile("w+b") as verified:
        checksum = hashlib.sha256()
        while chunk := source.read(1024 * 1024):
            checksum.update(chunk)
            verified.write(chunk)
        if checksum.hexdigest() != expected_sha256:
            raise SnapshotError("file_checksum_mismatch")
        verified.seek(0)
        yield verified


def records(
    snapshot: BinaryIO, manifest: Manifest,
) -> Iterator[tuple[int, UUID, str]]:
    number = 0
    while data := snapshot.readline(MAX_LINE_BYTES + 1):
        number += 1
        if number > manifest.row_count:
            raise SnapshotError("row_count_mismatch")
        if len(data) > MAX_LINE_BYTES:
            raise SnapshotError("record_too_large")
        try:
            line = data.decode("utf-8")
            envelope = json.loads(
                line, object_pairs_hook=_unique_keys, parse_constant=_reject_constant,
                parse_float=Decimal,
            )
        except (ValueError, ArithmeticError, RecursionError):
            raise SnapshotError("invalid_record_json") from None
        if (
            not isinstance(envelope, dict)
            or set(envelope) - {"relation_name", "row_locator", "external_id", "raw"}
            or not isinstance(envelope.get("raw"), dict)
        ):
            raise SnapshotError("invalid_record_fields")
        relation, locator = envelope.get("relation_name"), envelope.get("row_locator")
        external_id = envelope.get("external_id")
        if (
            not isinstance(relation, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", relation)
            or not isinstance(locator, str) or not locator.strip() or len(locator) > 512
            or "\0" in locator or (external_id is not None and (
                not isinstance(external_id, str) or len(external_id) > 512 or "\0" in external_id
            ))
        ):
            raise SnapshotError("invalid_record_locator")
        key = json.dumps([
            manifest.source_code, manifest.file_sha256, manifest.parser_version, relation, locator,
        ], separators=(",", ":"))
        yield number, uuid5(RECORD_NAMESPACE, key), line
    if number != manifest.row_count:
        raise SnapshotError("row_count_mismatch")
