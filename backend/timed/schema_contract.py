"""The exact database contract this server was tested with.

Alembic's version table is closed to the runtime role, and a version number would not notice a disabled
trigger or a lost policy. The digest therefore covers what actually protects the data. A later schema is
not assumed to fit: once that combination is tested, its digest goes to TIMED_TESTED_SCHEMA_CONTRACTS.

    python -m timed.schema_contract    # prints the digest of the configured database
"""

import re
from hashlib import sha256
from time import monotonic

from sqlalchemy import text
from sqlalchemy.orm import Session

TESTED = frozenset({
    "8d3aaf163f6c01ec775ed841d56e72ff40080099ec30595ac65785e78e0dae6f",  # 0009_schedule
})
# Reading the catalog takes tens of milliseconds, so writes rely on a fresh confirmation.
# Readiness never does. A failed statement still rolls back its whole transaction.
CONFIRMED_SECONDS = 10

# Every line describes one object of the schemas that hold accounts, stock and history.
_OBJECTS = text(r"""
    WITH spaces AS (SELECT oid, nspname FROM pg_namespace WHERE nspname IN ('app', 'auth', 'sync')),
    tables AS (SELECT c.oid, s.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity
               FROM pg_class c JOIN spaces s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S'))
    SELECT line FROM (
        SELECT concat_ws('|', 'table', nspname, relname, relkind, relrowsecurity, relforcerowsecurity,
            CASE WHEN relkind = 'S' THEN has_sequence_privilege(oid, 'USAGE')::text ELSE concat_ws(',',
                has_table_privilege(oid, 'SELECT'), has_table_privilege(oid, 'INSERT'),
                has_table_privilege(oid, 'UPDATE'), has_table_privilege(oid, 'DELETE'),
                has_table_privilege(oid, 'TRUNCATE')) END) AS line
        FROM tables
        UNION ALL
        SELECT concat_ws('|', 'column', t.nspname, t.relname, a.attname, format_type(a.atttypid, a.atttypmod),
            a.attnotnull, a.attidentity, a.attgenerated, coalesce(pg_get_expr(d.adbin, d.adrelid), '-'),
            has_column_privilege(t.oid, a.attnum, 'SELECT'), has_column_privilege(t.oid, a.attnum, 'INSERT'),
            has_column_privilege(t.oid, a.attnum, 'UPDATE'))
        FROM tables t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef d ON (d.adrelid, d.adnum) = (a.attrelid, a.attnum) WHERE t.relkind <> 'S'
        UNION ALL
        SELECT concat_ws('|', 'constraint', t.nspname, t.relname, k.conname, k.convalidated,
            pg_get_constraintdef(k.oid))
        FROM tables t JOIN pg_constraint k ON k.conrelid = t.oid WHERE k.contype IN ('c', 'f', 'p', 'u', 'x')
        UNION ALL
        SELECT concat_ws('|', 'unique', t.nspname, t.relname, i.indisvalid, pg_get_indexdef(i.indexrelid))
        FROM tables t JOIN pg_index i ON i.indrelid = t.oid WHERE i.indisunique
        UNION ALL
        SELECT concat_ws('|', 'trigger', t.nspname, t.relname, g.tgenabled, pg_get_triggerdef(g.oid))
        FROM tables t JOIN pg_trigger g ON g.tgrelid = t.oid WHERE NOT g.tgisinternal
        UNION ALL
        SELECT concat_ws('|', 'policy', t.nspname, t.relname, p.polname, p.polcmd, p.polpermissive,
            (SELECT string_agg(CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r) END, ',' ORDER BY pg_get_userbyid(r) COLLATE "C")
             FROM unnest(p.polroles) r),
            coalesce(pg_get_expr(p.polqual, p.polrelid), '-'), coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'))
        FROM tables t JOIN pg_policy p ON p.polrelid = t.oid
        UNION ALL
        SELECT concat_ws('|', 'function', s.nspname, f.proname, pg_get_function_identity_arguments(f.oid),
            pg_get_function_result(f.oid), f.prosecdef, f.provolatile, coalesce(array_to_string(f.proconfig, ','), '-'),
            has_function_privilege(f.oid, 'EXECUTE'), f.prosrc)
        FROM pg_proc f JOIN spaces s ON s.oid = f.pronamespace
        UNION ALL
        SELECT concat_ws('|', 'schema', nspname, has_schema_privilege(oid, 'USAGE'), has_schema_privilege(oid, 'CREATE'))
        FROM pg_namespace WHERE nspname IN ('app', 'auth', 'sync', 'catalog')
        UNION ALL
        -- Units and packages are read from the medicine catalog. Its other tables are closed and not described here.
        SELECT concat_ws('|', 'catalog', c.relname, has_table_privilege(c.oid, 'SELECT'),
            has_any_column_privilege(c.oid, 'INSERT, UPDATE'), has_table_privilege(c.oid, 'DELETE, TRUNCATE'))
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'catalog'
        WHERE c.relkind IN ('r', 'p', 'v', 'm') AND (has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE')
            OR has_table_privilege(c.oid, 'DELETE, TRUNCATE'))
    ) objects ORDER BY line COLLATE "C"
""")


def objects(session: Session) -> list[str]:
    # Function bodies keep the line endings and spacing of the migration file they came from.
    return [re.sub(r"\s+", " ", line).strip() for line in session.scalars(_OBJECTS)]


def digest(session: Session) -> str:
    return sha256("\n".join(objects(session)).encode()).hexdigest()


class SchemaContract:
    def __init__(self, tested: frozenset[str] = frozenset()):
        self.tested = TESTED | tested
        self.confirmed_at: float | None = None

    def holds(self, session: Session, *, fresh: bool = False) -> bool:
        # Read once: another thread may withdraw the confirmation at any moment.
        confirmed, started = self.confirmed_at, monotonic()
        if not fresh and confirmed is not None and started - confirmed < CONFIRMED_SECONDS:
            return True
        self.confirmed_at = None
        if digest(session) not in self.tested:
            return False
        self.confirmed_at = started
        return True


if __name__ == "__main__":
    from timed.config import Settings
    from timed.db import Database

    database = Database(Settings())
    try:
        with database.transaction() as current:
            print(digest(current))
    finally:
        database.close()
