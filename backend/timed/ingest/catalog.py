import argparse
import json
import sqlite3
import sys
from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

import psycopg
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from timed.ingest.adapters import ADAPTERS, prepare_snapshot
from timed.ingest.loader import StagingSettings, load_snapshot
from timed.ingest.normalize import normalize_catalog
from timed.ingest.snapshot import SnapshotError


def main() -> int:
    parser = argparse.ArgumentParser(description="Stage and normalize catalog snapshots in a closed database")
    commands = parser.add_subparsers(dest="command", required=True)
    stage = commands.add_parser("stage", help="Adapt a verified KG, RU or Web snapshot and run the staging loader")
    stage.add_argument("--adapter", choices=ADAPTERS, required=True)
    stage.add_argument("--input", type=Path, required=True)
    stage.add_argument("--sha256", required=True)
    stage.add_argument("--source-version", required=True)
    stage.add_argument("--fetched-at", type=datetime.fromisoformat, required=True)
    stage.add_argument("--published-on", type=date.fromisoformat)
    normalize = commands.add_parser("normalize", help="Normalize staged imports and queue repeated GTINs for review")
    normalize.add_argument("--import-id", type=UUID, action="append", required=True)
    normalize.add_argument("--batch-size", type=int, default=512)
    args = parser.parse_args()
    try:
        settings = StagingSettings()
        if args.command == "stage":
            with TemporaryDirectory(prefix="timed-catalog-") as work:
                manifest, snapshot = prepare_snapshot(
                    args.adapter, args.input, Path(work), checksum=args.sha256, source_version=args.source_version,
                    fetched_at=args.fetched_at, published_on=args.published_on,
                )
                result = load_snapshot(settings, manifest, snapshot)
        else:
            result = normalize_catalog(settings, args.import_id, batch_size=args.batch_size)
    except SnapshotError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (ValidationError, OSError, sqlite3.Error, SQLAlchemyError, psycopg.Error):
        print("catalog_configuration_or_database_error", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
