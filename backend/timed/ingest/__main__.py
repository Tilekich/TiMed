import argparse
import json
import sys
from pathlib import Path

import psycopg
from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from timed.ingest.loader import StagingSettings, load_snapshot
from timed.ingest.snapshot import SnapshotError


def main() -> int:
    parser = argparse.ArgumentParser(description="Load a verified source snapshot into closed TiMed staging")
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--snapshot", required=True, type=Path)
    parser.add_argument("--batch-size", type=int, default=128)
    args = parser.parse_args()
    try:
        result = load_snapshot(
            StagingSettings(), args.manifest, args.snapshot, batch_size=args.batch_size,
        )
    except SnapshotError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (ValidationError, OSError, SQLAlchemyError, psycopg.Error):
        print("staging_configuration_or_io_error", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
