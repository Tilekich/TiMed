-- Read-only check of a filled database, for example a restored copy after a migration.
-- verify.sql writes fixtures and therefore needs an empty database; this script changes nothing.
-- Run as the schema owner:  psql -X -v ON_ERROR_STOP=1 -d timed_copy -f database/verify_data.sql
-- Compare the printed totals before and after a migration. Any failure stops with an error.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
-- Fail instead of silently checking only the rows that a restricted role may see.
SET LOCAL row_security = off;
DO $check$
DECLARE broken text[] := '{}'; totals text;
BEGIN
  IF EXISTS(SELECT FROM app.batches b WHERE b.balance<0 OR b.balance<>
      (SELECT coalesce(sum(m.delta),0) FROM app.movements m WHERE m.batch_id=b.id)) THEN
    broken:=broken||'balance differs from the ledger'::text;
  END IF;
  IF EXISTS(SELECT FROM app.occurrences o WHERE (o.state='taken')::int<>
      (SELECT count(*) FROM app.movements m WHERE m.occurrence_id=o.id AND m.kind='take'
        AND NOT EXISTS(SELECT FROM app.movements r WHERE r.reverses=m.id))) THEN
    broken:=broken||'a taken dose needs exactly one active debit'::text;
  END IF;
  IF EXISTS(SELECT FROM sync.commands WHERE status='pending') THEN
    broken:=broken||'pending commands remain'::text;
  END IF;
  IF EXISTS(SELECT FROM app.movements m JOIN sync.commands c ON c.id=m.command_id WHERE c.status<>'applied') THEN
    broken:=broken||'a movement belongs to a command that was not applied'::text;
  END IF;
  IF EXISTS(SELECT FROM app.households h WHERE h.cursor<>
      (SELECT count(*) FROM sync.changes c WHERE c.household_id=h.id)) THEN
    broken:=broken||'the change feed has gaps'::text;
  END IF;
  -- Tables of migration 0009. PL/pgSQL plans a statement only when it runs, so older schemas pass.
  IF to_regclass('app.intake_events') IS NOT NULL THEN
    IF EXISTS(SELECT FROM app.occurrences o WHERE o.version<>
        (SELECT count(*) FROM app.intake_events e WHERE e.occurrence_id=o.id)) THEN
      broken:=broken||'the intake history does not cover every version'::text;
    END IF;
    IF EXISTS(SELECT FROM app.occurrences o JOIN app.intake_events e ON (e.occurrence_id,e.version)=(o.id,o.version)
        WHERE (e.state,e.marked_at) IS DISTINCT FROM (o.state,o.marked_at)) OR
       EXISTS(SELECT FROM app.intake_events e LEFT JOIN app.intake_events p
        ON (p.occurrence_id,p.version)=(e.occurrence_id,e.version-1) WHERE e.previous IS DISTINCT FROM p.state) THEN
      broken:=broken||'the intake history is not continuous'::text;
    END IF;
    IF EXISTS(SELECT FROM app.intake_events e JOIN sync.commands c ON c.id=e.command_id WHERE c.status<>'applied') OR
       EXISTS(SELECT FROM app.intake_events e WHERE e.state='taken' AND e.previous IS DISTINCT FROM 'taken'
        AND NOT EXISTS(SELECT FROM app.movements m WHERE m.command_id=e.command_id AND m.occurrence_id=e.occurrence_id)) OR
       EXISTS(SELECT FROM app.intake_events e WHERE e.previous='taken' AND e.state<>'taken'
        AND NOT EXISTS(SELECT FROM app.movements r JOIN app.movements m ON m.id=r.reverses
          WHERE r.command_id=e.command_id AND m.occurrence_id=e.occurrence_id)) THEN
      broken:=broken||'an intake event names the wrong command'::text;
    END IF;
    IF EXISTS(SELECT FROM app.occurrences o JOIN app.slots s ON s.id=o.slot_id JOIN app.plans p ON p.id=s.plan_id
        WHERE o.state<>'pending' AND (o.local_day<greatest(p.starts_on,s.starts_on) OR
          o.local_day>least(p.ends_on,s.ends_on) OR p.deleted_at IS NOT NULL OR s.deleted_at IS NOT NULL)) THEN
      broken:=broken||'a mark lies outside its plan'::text;
    END IF;
    IF EXISTS(SELECT FROM app.prior_intakes x JOIN app.occurrences o ON (o.slot_id,o.local_day)=(x.slot_id,x.local_day)) THEN
      broken:=broken||'a dose is counted both before and after the transfer'::text;
    END IF;
  END IF;
  IF cardinality(broken)>0 THEN
    RAISE EXCEPTION 'Data check failed: %', array_to_string(broken,'; ') USING ERRCODE='23514';
  END IF;
  SELECT format('groups %s, batches %s, stock %s, movements %s, commands %s, plans %s, intakes %s',
    (SELECT count(*) FROM app.households),(SELECT count(*) FROM app.batches),(SELECT coalesce(sum(balance),0) FROM app.batches),
    (SELECT count(*) FROM app.movements),(SELECT count(*) FROM sync.commands),(SELECT count(*) FROM app.plans),
    (SELECT count(*) FROM app.occurrences)) INTO totals;
  RAISE NOTICE 'Data check passed: %', totals;
END $check$;
ROLLBACK;
