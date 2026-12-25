"""Server schedule: intake history, repeatable takes and marks made before the transfer."""

from alembic import op

revision = "0009_schedule"
down_revision = "0008_legacy_cutover"
branch_labels = None
depends_on = None

RECORD = """
CREATE OR REPLACE FUNCTION sync.record_change() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE seq bigint; v bigint := 1; action text := 'upsert';
BEGIN
  IF TG_TABLE_NAME %s THEN
    v:=NEW.version;
    IF NEW.deleted_at IS NOT NULL THEN action:='delete'; END IF;
  END IF;
  UPDATE app.households SET cursor=cursor+1 WHERE id=NEW.household_id RETURNING cursor INTO seq;
  INSERT INTO sync.changes(household_id,cursor,entity,entity_id,version,kind)
    VALUES(NEW.household_id,seq,TG_TABLE_NAME,NEW.id,v,action);
  RETURN NEW;
END $$;
"""
SCOPE = """
ALTER POLICY change_scope ON sync.changes USING (
  CASE entity
    WHEN 'plans' THEN EXISTS(SELECT FROM app.plans p WHERE p.id=entity_id)
    WHEN 'slots' THEN EXISTS(SELECT FROM app.slots s WHERE s.id=entity_id)
    WHEN 'occurrences' THEN EXISTS(SELECT FROM app.occurrences o WHERE o.id=entity_id)
    WHEN 'movements' THEN EXISTS(SELECT FROM app.movements m WHERE m.id=entity_id)
    %s
    ELSE entity IN ('cabinets','places','items','batches','receipts','receipt_items')
  END
);
"""


def run(sql: str):
    return op.get_bind().exec_driver_sql(sql, execution_options={"no_parameters": True})


def upgrade() -> None:
    if not run("""
        SELECT NOT (r.rolsuper OR r.rolbypassrls)
          AND (SELECT count(*) FROM pg_catalog.pg_namespace n
               WHERE n.nspname IN ('app', 'sync') AND n.nspowner = r.oid) = 2
        FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
    """).scalar_one_or_none():
        raise RuntimeError("Migrate as the existing app and sync schema owner without SUPERUSER or BYPASSRLS")
    run("LOCK TABLE sync.commands IN SHARE ROW EXCLUSIVE MODE")
    if run("SELECT EXISTS (SELECT FROM sync.commands WHERE status='pending')").scalar_one():
        raise RuntimeError("Cannot migrate with unfinished commands: settle them and stop writers first")
    run("""
        ALTER TABLE app.slots ADD COLUMN starts_on date, ADD COLUMN ends_on date,
          ADD CONSTRAINT slot_days CHECK (ends_on>=starts_on);
        DROP INDEX app.active_slot;
        CREATE UNIQUE INDEX active_slot ON app.slots(plan_id,local_time)
          WHERE deleted_at IS NULL AND ends_on IS NULL;
        GRANT UPDATE(ends_on) ON app.slots TO timed_runtime;
        -- Erasing an account looks for references by these keys among everyone's rows.
        CREATE INDEX slots_by_plan ON app.slots(plan_id);
        CREATE INDEX plans_by_item ON app.plans(item_id);

        -- A local reminder moves once: its time ID is derived from the import.
        CREATE TABLE app.transferred_slots (
          slot_id uuid PRIMARY KEY,
          household_id uuid NOT NULL,
          import_id uuid NOT NULL,
          owner_id uuid NOT NULL,
          transferred_at timestamptz NOT NULL DEFAULT statement_timestamp(),
          FOREIGN KEY (household_id,slot_id) REFERENCES app.slots(household_id,id) ON DELETE CASCADE,
          FOREIGN KEY (import_id,owner_id,household_id)
            REFERENCES app.legacy_imports(id,owner_id,household_id) ON DELETE CASCADE,
          UNIQUE (slot_id,household_id,import_id,owner_id)
        );
        CREATE INDEX transferred_by_import ON app.transferred_slots(import_id);
        -- Already part of the imported balance, so these never touch the stock ledger.
        CREATE TABLE app.prior_intakes (
          id uuid PRIMARY KEY,
          household_id uuid NOT NULL,
          slot_id uuid NOT NULL,
          import_id uuid NOT NULL,
          owner_id uuid NOT NULL,
          local_day date NOT NULL CHECK (isfinite(local_day)),
          local_time time NOT NULL CHECK (local_time < time '24:00'),
          quantity catalog.amount NOT NULL,
          marked_at timestamptz CHECK (isfinite(marked_at)),
          origin text NOT NULL CHECK (origin IN ('imported','declared')),
          recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
          FOREIGN KEY (slot_id,household_id,import_id,owner_id)
            REFERENCES app.transferred_slots(slot_id,household_id,import_id,owner_id) ON DELETE CASCADE,
          UNIQUE (slot_id,local_day)
        );
        CREATE TABLE app.intake_events (
          occurrence_id uuid NOT NULL,
          version bigint NOT NULL,
          household_id uuid NOT NULL,
          command_id uuid NOT NULL,
          previous text,
          state text NOT NULL CHECK (previous IS NOT NULL OR version=1),
          marked_at timestamptz,
          recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
          PRIMARY KEY (occurrence_id,version),
          FOREIGN KEY (household_id,occurrence_id) REFERENCES app.occurrences(household_id,id) ON DELETE CASCADE,
          FOREIGN KEY (household_id,command_id) REFERENCES sync.commands(household_id,id)
        );
        CREATE INDEX intake_events_command ON app.intake_events(household_id,command_id);

        CREATE FUNCTION app.check_occurrence_day() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        BEGIN
          PERFORM 1 FROM app.slots WHERE id=NEW.slot_id FOR UPDATE;
          IF EXISTS(SELECT FROM app.prior_intakes x WHERE x.slot_id=NEW.slot_id AND x.local_day=NEW.local_day) THEN
            RAISE EXCEPTION 'dose counted before transfer' USING ERRCODE='23514';
          END IF;
          IF NOT EXISTS(SELECT FROM app.slots s JOIN app.plans p ON p.id=s.plan_id
              WHERE s.id=NEW.slot_id AND NEW.local_day>=greatest(p.starts_on,s.starts_on)
                AND NEW.local_day<=coalesce(least(p.ends_on,s.ends_on),NEW.local_day)
                AND (NEW.local_day-p.starts_on)%p.every_n_days=0
                AND (p.iso_weekdays IS NULL OR extract(isodow FROM NEW.local_day)::smallint=ANY(p.iso_weekdays))) THEN
            RAISE EXCEPTION 'day outside schedule' USING ERRCODE='23514';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER occurrence_day BEFORE INSERT ON app.occurrences
          FOR EACH ROW EXECUTE FUNCTION app.check_occurrence_day();
        CREATE FUNCTION app.check_prior_intake() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        BEGIN
          PERFORM 1 FROM app.slots WHERE id=NEW.slot_id FOR UPDATE;
          IF EXISTS(SELECT FROM app.occurrences o WHERE o.slot_id=NEW.slot_id AND o.local_day=NEW.local_day) THEN
            RAISE EXCEPTION 'dose already tracked' USING ERRCODE='23514';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER prior_intake_day BEFORE INSERT ON app.prior_intakes
          FOR EACH ROW EXECUTE FUNCTION app.check_prior_intake();

        CREATE FUNCTION app.check_transferred_slot() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        BEGIN
          IF NOT EXISTS(SELECT FROM app.slots s JOIN app.plans p ON p.id=s.plan_id
              WHERE s.id=NEW.slot_id AND p.household_id=NEW.household_id AND p.for_account=NEW.owner_id) THEN
            RAISE EXCEPTION 'transferred time belongs to another account' USING ERRCODE='23514';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER transferred_owner BEFORE INSERT ON app.transferred_slots
          FOR EACH ROW EXECUTE FUNCTION app.check_transferred_slot();

        -- The caller names the command it is executing. Like expect_version, it lasts for one transaction.
        CREATE FUNCTION sync.bind_command(command uuid) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM set_config('timed.command',concat(pg_current_xact_id(),':',command),true);
        END $$;
        CREATE FUNCTION app.record_intake() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        DECLARE cmd uuid; bound text := current_setting('timed.command',true);
        BEGIN
          IF split_part(bound,':',1)=pg_current_xact_id()::text THEN
            SELECT c.id INTO cmd FROM app.slots s JOIN app.plans p ON p.id=s.plan_id
              JOIN sync.commands c ON c.household_id=p.household_id AND c.actor_id=p.for_account
              WHERE s.id=NEW.slot_id AND c.id=split_part(bound,':',2)::uuid AND c.status='pending';
          END IF;
          IF cmd IS NULL THEN RAISE EXCEPTION 'intake requires its command' USING ERRCODE='23514'; END IF;
          INSERT INTO app.intake_events(occurrence_id,version,household_id,command_id,previous,state,marked_at)
            VALUES(NEW.id,NEW.version,NEW.household_id,cmd,CASE WHEN TG_OP='UPDATE' THEN OLD.state END,
                   NEW.state,NEW.marked_at);
          RETURN NULL;
        END $$;
        CREATE TRIGGER record_intake AFTER INSERT OR UPDATE ON app.occurrences
          FOR EACH ROW EXECUTE FUNCTION app.record_intake();
        CREATE FUNCTION app.check_event() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        BEGIN
          IF NOT EXISTS(SELECT FROM sync.commands c WHERE c.id=NEW.command_id AND c.status='applied') THEN
            RAISE EXCEPTION 'intake event requires an applied command' USING ERRCODE='23514';
          END IF;
          IF (NEW.state='taken' AND NEW.previous IS DISTINCT FROM 'taken' AND NOT EXISTS(
                SELECT FROM app.movements m WHERE m.command_id=NEW.command_id AND m.kind='take'
                  AND m.occurrence_id=NEW.occurrence_id))
            OR (NEW.previous='taken' AND NEW.state<>'taken' AND NOT EXISTS(
                SELECT FROM app.movements r JOIN app.movements m ON m.id=r.reverses
                  WHERE r.command_id=NEW.command_id AND m.occurrence_id=NEW.occurrence_id)) THEN
            RAISE EXCEPTION 'intake event and ledger name different commands' USING ERRCODE='23514';
          END IF;
          RETURN NULL;
        END $$;
        CREATE CONSTRAINT TRIGGER check_event AFTER INSERT ON app.intake_events
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_event();

        DROP INDEX app.one_take;
        CREATE INDEX movement_by_occurrence ON app.movements(occurrence_id) WHERE occurrence_id IS NOT NULL;
        CREATE FUNCTION app.single_active_take() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
        BEGIN
          PERFORM 1 FROM app.occurrences WHERE id=NEW.occurrence_id FOR UPDATE;
          IF EXISTS(SELECT FROM app.movements m WHERE m.occurrence_id=NEW.occurrence_id AND m.kind='take'
              AND m.id<>NEW.id AND NOT EXISTS(SELECT FROM app.movements r WHERE r.reverses=m.id)) THEN
            RAISE EXCEPTION 'dose already debited' USING ERRCODE='23505';
          END IF;
          RETURN NULL;
        END $$;
        CREATE TRIGGER single_active_take AFTER INSERT ON app.movements
          FOR EACH ROW WHEN (NEW.kind='take') EXECUTE FUNCTION app.single_active_take();

        CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON app.transferred_slots
          FOR EACH ROW EXECUTE FUNCTION app.immutable_event();
        CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON app.prior_intakes
          FOR EACH ROW EXECUTE FUNCTION app.immutable_event();
        CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON app.intake_events
          FOR EACH ROW EXECUTE FUNCTION app.immutable_event();
    """)
    run(RECORD % "NOT IN ('movements','prior_intakes')")
    run("""
        CREATE TRIGGER publish_change AFTER INSERT ON app.prior_intakes
          FOR EACH ROW EXECUTE FUNCTION sync.record_change();
        ALTER TABLE app.transferred_slots ENABLE ROW LEVEL SECURITY;
        ALTER TABLE app.prior_intakes ENABLE ROW LEVEL SECURITY;
        ALTER TABLE app.intake_events ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_transfer ON app.transferred_slots FOR SELECT
          USING (owner_id=app.actor() AND app.allowed(household_id,false));
        CREATE POLICY own_transfer_insert ON app.transferred_slots FOR INSERT
          WITH CHECK (owner_id=app.actor() AND app.allowed(household_id,true));
        CREATE POLICY prior_read ON app.prior_intakes FOR SELECT
          USING (app.allowed(household_id,false) AND EXISTS(SELECT FROM app.slots s WHERE s.id=slot_id));
        CREATE POLICY prior_insert ON app.prior_intakes FOR INSERT
          WITH CHECK (owner_id=app.actor() AND app.allowed(household_id,true));
        CREATE POLICY event_read ON app.intake_events FOR SELECT
          USING (app.allowed(household_id,false) AND EXISTS(SELECT FROM app.occurrences o WHERE o.id=occurrence_id));
        GRANT SELECT,INSERT ON app.transferred_slots,app.prior_intakes TO timed_runtime;
        GRANT SELECT ON app.intake_events TO timed_runtime;
        REVOKE ALL ON FUNCTION app.check_occurrence_day(),app.check_prior_intake(),app.check_transferred_slot(),
          app.record_intake(),app.check_event(),app.single_active_take(),sync.bind_command(uuid) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION sync.bind_command(uuid) TO timed_runtime;
    """)
    run(SCOPE % "WHEN 'prior_intakes' THEN EXISTS(SELECT FROM app.prior_intakes x WHERE x.id=entity_id)")


def downgrade() -> None:
    run("LOCK TABLE app.plans,app.slots,app.occurrences,app.movements IN ACCESS EXCLUSIVE MODE")
    if run("SELECT EXISTS (SELECT FROM app.plans)").scalar_one():
        raise RuntimeError("Cannot downgrade after schedules exist: intake history must be preserved")
    run(SCOPE % "")
    run("""
        DROP TABLE app.intake_events,app.prior_intakes,app.transferred_slots;
        DROP TRIGGER occurrence_day ON app.occurrences;
        DROP TRIGGER record_intake ON app.occurrences;
        DROP TRIGGER single_active_take ON app.movements;
        DROP FUNCTION app.check_occurrence_day(),app.check_prior_intake(),app.check_transferred_slot(),
          app.record_intake(),app.check_event(),app.single_active_take(),sync.bind_command(uuid);
        DROP INDEX app.movement_by_occurrence,app.active_slot,app.slots_by_plan,app.plans_by_item;
        CREATE UNIQUE INDEX one_take ON app.movements(occurrence_id) WHERE kind='take';
        ALTER TABLE app.slots DROP COLUMN starts_on,DROP COLUMN ends_on;
        CREATE UNIQUE INDEX active_slot ON app.slots(plan_id,local_time) WHERE deleted_at IS NULL;
    """)
    run(RECORD % "<> 'movements'")
