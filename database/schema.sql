-- TiMed / PostgreSQL 17. Review draft for a new, empty database.
-- No deployment, application grants or source data. Run as a dedicated owner.
BEGIN;
CREATE SCHEMA ingest;
CREATE SCHEMA catalog;
CREATE SCHEMA app;
CREATE SCHEMA sync;
REVOKE ALL ON SCHEMA ingest, catalog, app, sync FROM PUBLIC;

CREATE DOMAIN catalog.label AS text CHECK (btrim(VALUE) <> '');
CREATE DOMAIN catalog.country AS text CHECK (VALUE ~ '^[A-Z]{2}$');
CREATE DOMAIN catalog.amount AS numeric
  CHECK (VALUE > 0 AND VALUE < 1e15 AND VALUE = trunc(VALUE, 6));
CREATE DOMAIN ingest.digest AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');

CREATE TABLE ingest.sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code catalog.label NOT NULL UNIQUE,
  origin catalog.label NOT NULL,
  terms text,
  distribution text NOT NULL DEFAULT 'unknown'
    CHECK (distribution IN ('unknown','restricted','permitted'))
);
CREATE TABLE ingest.imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES ingest.sources,
  file_sha256 ingest.digest NOT NULL,
  upstream_sha256 ingest.digest,
  published_on date,
  source_version text,
  parser_version catalog.label NOT NULL,
  fetched_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'staging'
    CHECK (state IN ('staging','checked','published','failed','withdrawn')),
  counts jsonb NOT NULL DEFAULT '{}',
  UNIQUE (source_id, file_sha256, parser_version)
);
-- Exact bytes remain in the access-controlled, immutable source snapshot.
CREATE TABLE ingest.records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id uuid NOT NULL REFERENCES ingest.imports,
  relation_name catalog.label NOT NULL,
  row_locator catalog.label NOT NULL,
  external_id text,
  raw jsonb NOT NULL,
  raw_sha256 ingest.digest NOT NULL,
  UNIQUE (import_id, relation_name, row_locator)
);
CREATE INDEX records_external ON ingest.records (external_id);
CREATE TABLE ingest.staging (
  record_id uuid PRIMARY KEY REFERENCES ingest.records,
  parsed jsonb,
  issues jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(issues) = 'array'),
  state text NOT NULL DEFAULT 'new'
    CHECK (state IN ('new','ready','quarantine','linked','duplicate'))
);

CREATE TABLE catalog.units (
  code catalog.label PRIMARY KEY,
  dimension catalog.label NOT NULL,
  display_name catalog.label NOT NULL
);
CREATE TABLE catalog.forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label catalog.label NOT NULL
);
CREATE TABLE catalog.substances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label catalog.label NOT NULL
);
CREATE TABLE catalog.manufacturers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label catalog.label NOT NULL,
  country catalog.country
);
CREATE TABLE catalog.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text CHECK (kind IN ('medicine','supplement','device','other')),
  form_id uuid REFERENCES catalog.forms,
  basis_record uuid NOT NULL REFERENCES ingest.records,
  supersedes uuid REFERENCES catalog.products,
  CHECK (supersedes <> id)
);
CREATE TABLE catalog.trade_names (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES catalog.products,
  label catalog.label NOT NULL,
  locale text,
  is_alias boolean NOT NULL DEFAULT false,
  record_id uuid NOT NULL REFERENCES ingest.records
);
CREATE INDEX trade_names_lookup ON catalog.trade_names (lower(label));
CREATE TABLE catalog.composition (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES catalog.products,
  substance_id uuid NOT NULL REFERENCES catalog.substances,
  strength catalog.amount,
  strength_unit text REFERENCES catalog.units,
  per_value catalog.amount,
  per_unit text REFERENCES catalog.units,
  record_id uuid NOT NULL REFERENCES ingest.records,
  CHECK ((strength IS NULL) = (strength_unit IS NULL)),
  CHECK ((per_value IS NULL) = (per_unit IS NULL)),
  CHECK (per_value IS NULL OR strength IS NOT NULL)
);
CREATE INDEX composition_product ON catalog.composition(product_id);
CREATE TABLE catalog.packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES catalog.products,
  size_value catalog.amount,
  size_unit text REFERENCES catalog.units,
  presentation text,
  basis_record uuid NOT NULL REFERENCES ingest.records,
  supersedes uuid REFERENCES catalog.packages,
  UNIQUE(product_id,id),
  CHECK (supersedes <> id),
  CHECK ((size_value IS NULL) = (size_unit IS NULL))
);
CREATE INDEX packages_product ON catalog.packages(product_id);
CREATE TABLE catalog.package_sources (
  package_id uuid NOT NULL REFERENCES catalog.packages,
  record_id uuid NOT NULL REFERENCES ingest.records,
  field_map jsonb NOT NULL DEFAULT '{}',
  label_raw text,
  dosage_text text,
  dosage_method text CHECK (dosage_method IN ('source','label_parser','manual')),
  dosage_normalized_by_source text,
  package_level text CHECK (package_level IN ('primary','secondary','group')),
  primary_type text,
  primary_count_text text,
  primary_size_text text,
  primary_description text,
  secondary_type text,
  secondary_quantity catalog.amount,
  volume_text text,
  is_active boolean,
  CHECK ((dosage_text IS NULL) = (dosage_method IS NULL)),
  CHECK (jsonb_typeof(field_map)='object'),
  PRIMARY KEY(package_id, record_id)
);
CREATE INDEX package_sources_record ON catalog.package_sources(record_id);
CREATE TABLE catalog.package_makers (
  package_id uuid NOT NULL,
  record_id uuid NOT NULL,
  maker_id uuid NOT NULL REFERENCES catalog.manufacturers,
  role catalog.label NOT NULL,
  PRIMARY KEY(package_id, maker_id, role, record_id),
  FOREIGN KEY(package_id, record_id) REFERENCES catalog.package_sources
);
CREATE TABLE catalog.registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES catalog.products,
  package_id uuid,
  record_id uuid NOT NULL REFERENCES ingest.records,
  country catalog.country NOT NULL,
  number text,
  holder_raw text,
  source_status text,
  is_active boolean,
  valid_from date,
  valid_to date,
  CHECK (valid_to >= valid_from),
  FOREIGN KEY(product_id,package_id) REFERENCES catalog.packages(product_id,id),
  FOREIGN KEY(package_id, record_id) REFERENCES catalog.package_sources
);
CREATE INDEX registration_lookup ON catalog.registrations(country,number);
CREATE INDEX registration_product ON catalog.registrations(product_id,package_id);

CREATE FUNCTION catalog.valid_gtin14(v text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN v ~ '^[0-9]{14}$' AND v <> '00000000000000' THEN
    (SELECT sum(substr(v,i,1)::int * CASE WHEN i%2=1 THEN 3 ELSE 1 END)
       FROM generate_series(1,14) i) % 10 = 0
  ELSE false END
$$;

-- Global evidence set: new evidence from ANY market invalidates prior decisions.
CREATE TABLE catalog.gtin_cases (
  gtin text PRIMARY KEY CHECK (catalog.valid_gtin14(gtin)),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE catalog.claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gtin text NOT NULL REFERENCES catalog.gtin_cases,
  market catalog.country NOT NULL,
  package_id uuid NOT NULL,
  record_id uuid NOT NULL,
  raw_code catalog.label NOT NULL,
  digits text NOT NULL CHECK (digits ~ '^([0-9]{8}|[0-9]{12,14})$'),
  -- Raw GTIN field, not the entire GS1 carrier. Never strip arbitrary letters.
  CHECK (digits = regexp_replace(normalize(raw_code, NFKC), '[[:space:]-]+', '', 'g')),
  CHECK (gtin = lpad(digits,14,'0')),
  FOREIGN KEY(package_id, record_id) REFERENCES catalog.package_sources,
  UNIQUE (gtin, market, package_id, record_id),
  UNIQUE (gtin, market, id)
);
CREATE TABLE catalog.conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gtin text NOT NULL REFERENCES catalog.gtin_cases,
  category catalog.label NOT NULL,
  snapshot_fingerprint ingest.digest,
  analysis_version catalog.label NOT NULL,
  evidence jsonb NOT NULL,
  CHECK (jsonb_typeof(evidence)='object'),
  detected_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gtin, id)
);
CREATE INDEX conflict_lookup ON catalog.conflicts(gtin);
CREATE UNIQUE INDEX conflict_replay ON catalog.conflicts
  (gtin, analysis_version, category, snapshot_fingerprint) WHERE snapshot_fingerprint IS NOT NULL;
CREATE TABLE catalog.conflict_claims (
  gtin text NOT NULL,
  conflict_id uuid NOT NULL,
  market catalog.country NOT NULL,
  claim_id uuid NOT NULL,
  PRIMARY KEY(conflict_id, claim_id),
  FOREIGN KEY(gtin, conflict_id) REFERENCES catalog.conflicts(gtin,id),
  FOREIGN KEY(gtin, market, claim_id) REFERENCES catalog.claims(gtin,market,id)
);
CREATE TABLE catalog.reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gtin text NOT NULL REFERENCES catalog.gtin_cases,
  market catalog.country NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  decision text NOT NULL CHECK (decision IN ('approve','block','defer')),
  selected_claim uuid,
  reviewer_ref catalog.label NOT NULL,
  rationale catalog.label NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((decision='approve') = (selected_claim IS NOT NULL)),
  FOREIGN KEY(gtin, market, selected_claim) REFERENCES catalog.claims(gtin,market,id),
  UNIQUE(gtin, market, revision)
);
CREATE FUNCTION catalog.advance_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE catalog.gtin_cases SET revision=revision+1, updated_at=clock_timestamp()
   WHERE gtin=NEW.gtin;
  RETURN NEW;
END $$;
CREATE FUNCTION catalog.check_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM catalog.gtin_cases WHERE gtin=NEW.gtin AND revision=NEW.revision FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stale case' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER new_evidence AFTER INSERT ON catalog.claims
  FOR EACH ROW EXECUTE FUNCTION catalog.advance_case();
CREATE TRIGGER new_conflict AFTER INSERT ON catalog.conflicts
  FOR EACH ROW EXECUTE FUNCTION catalog.advance_case();
CREATE TRIGGER new_participant AFTER INSERT ON catalog.conflict_claims
  FOR EACH ROW EXECUTE FUNCTION catalog.advance_case();
CREATE TRIGGER current_review BEFORE INSERT ON catalog.reviews
  FOR EACH ROW EXECUTE FUNCTION catalog.check_review();

-- Internal candidate view. Distribution still requires clearance of ALL contributing fields.
CREATE VIEW catalog.reviewed_gtins AS
 SELECT r.gtin, r.market, c.package_id, r.id AS review_id, r.revision,
   (EXISTS (SELECT FROM catalog.claims other WHERE other.gtin=c.gtin AND other.id<>c.id)
    OR EXISTS (SELECT FROM catalog.conflicts f WHERE f.gtin=c.gtin)) AS manual_only
 FROM catalog.reviews r JOIN catalog.gtin_cases g USING(gtin,revision)
 JOIN catalog.claims c ON c.id=r.selected_claim
 JOIN catalog.package_sources ps ON (ps.package_id,ps.record_id)=(c.package_id,c.record_id)
 JOIN ingest.records x ON x.id=c.record_id
 JOIN ingest.imports i ON i.id=x.import_id
 JOIN ingest.sources s ON s.id=i.source_id
 WHERE r.decision='approve' AND i.state='published' AND s.distribution='permitted'
   AND ps.is_active IS TRUE
   AND EXISTS (
     SELECT FROM catalog.packages p
     JOIN catalog.registrations reg ON reg.product_id=p.product_id
       AND (reg.package_id IS NULL OR reg.package_id=p.id)
     JOIN ingest.records rr ON rr.id=reg.record_id
     WHERE p.id=c.package_id AND reg.country=c.market AND rr.import_id=i.id
       AND reg.is_active IS TRUE AND reg.valid_from<=CURRENT_DATE
       AND reg.valid_to>=CURRENT_DATE);

CREATE TABLE app.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer catalog.label NOT NULL,
  subject catalog.label NOT NULL,
  disabled_at timestamptz,
  UNIQUE(issuer,subject)
);
CREATE TABLE app.profiles (
  account_id uuid PRIMARY KEY REFERENCES app.accounts,
  display_name catalog.label NOT NULL,
  preferences jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(preferences)='object'),
  version bigint NOT NULL DEFAULT 1 CHECK(version>0)
);
CREATE TABLE app.households (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name catalog.label NOT NULL,
  cursor bigint NOT NULL DEFAULT 0 CHECK(cursor>=0),
  archived_at timestamptz
);
CREATE TABLE app.members (
  household_id uuid NOT NULL REFERENCES app.households,
  account_id uuid NOT NULL REFERENCES app.accounts,
  role text NOT NULL CHECK(role IN ('owner','editor','reader')),
  revoked_at timestamptz,
  PRIMARY KEY(household_id,account_id)
);
CREATE INDEX member_groups ON app.members(account_id) WHERE revoked_at IS NULL;
CREATE TABLE sync.commands (
  id uuid PRIMARY KEY,
  household_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  request_hash ingest.digest NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','applied','conflict','rejected')),
  received_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(household_id,actor_id) REFERENCES app.members,
  UNIQUE(household_id,id)
);
CREATE TABLE sync.changes (
  household_id uuid NOT NULL REFERENCES app.households,
  cursor bigint NOT NULL,
  entity catalog.label NOT NULL,
  entity_id uuid NOT NULL,
  version bigint NOT NULL CHECK(version>0),
  kind text NOT NULL CHECK(kind IN ('upsert','delete')),
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(household_id,cursor),
  UNIQUE(household_id,entity,entity_id,version)
);
CREATE TABLE sync.conflicts (
  command_id uuid PRIMARY KEY REFERENCES sync.commands,
  entity catalog.label NOT NULL,
  entity_id uuid NOT NULL,
  base_version bigint NOT NULL CHECK(base_version>=0),
  server_version bigint NOT NULL CHECK(server_version>=0),
  reason catalog.label NOT NULL,
  resolved_at timestamptz
);

-- Composite FKs enforce membership of the same household and cabinet throughout.
CREATE TABLE app.cabinets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL REFERENCES app.households,
  name catalog.label NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  UNIQUE(household_id,id)
);
CREATE TABLE app.places (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  cabinet_id uuid NOT NULL,
  name catalog.label NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  FOREIGN KEY(household_id,cabinet_id) REFERENCES app.cabinets(household_id,id),
  UNIQUE(household_id,cabinet_id,id)
);
CREATE TABLE app.receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL REFERENCES app.households,
  provider catalog.label NOT NULL,
  fingerprint ingest.digest NOT NULL,
  purchased_at timestamptz,
  currency text CHECK(currency ~ '^[A-Z]{3}$'),
  total_minor bigint CHECK(total_minor>=0),
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  UNIQUE(household_id,provider,fingerprint),
  UNIQUE(household_id,id)
);
CREATE TABLE app.receipt_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  line_no int NOT NULL CHECK(line_no>0),
  description catalog.label NOT NULL,
  purchased_quantity catalog.amount,
  total_minor bigint CHECK(total_minor>=0),
  package_id uuid REFERENCES catalog.packages,
  state text NOT NULL DEFAULT 'unmatched' CHECK(state IN ('unmatched','confirmed','ignored')),
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  FOREIGN KEY(household_id,receipt_id) REFERENCES app.receipts(household_id,id),
  UNIQUE(receipt_id,line_no),
  UNIQUE(household_id,id)
);
CREATE TABLE app.batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  cabinet_id uuid NOT NULL,
  place_id uuid NOT NULL,
  package_id uuid REFERENCES catalog.packages,
  display_name catalog.label NOT NULL,
  local_barcode text,
  lot text,
  acquired_on date,
  expires_on date,
  expiry_precision text CHECK(expiry_precision IN ('day','month')),
  expiry_origin text CHECK(expiry_origin IN ('manual','confirmed_scan','legacy')),
  expiry_confirmed_by uuid,
  expiry_confirmed_at timestamptz,
  unit text NOT NULL REFERENCES catalog.units,
  balance numeric NOT NULL DEFAULT 0 CHECK(balance>=0 AND balance<1e15),
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  FOREIGN KEY(household_id,cabinet_id,place_id) REFERENCES app.places(household_id,cabinet_id,id),
  FOREIGN KEY(household_id,expiry_confirmed_by) REFERENCES app.members,
  UNIQUE(household_id,id),
  UNIQUE(household_id,id,unit),
  CHECK ((expires_on IS NULL AND expiry_precision IS NULL AND expiry_origin IS NULL
           AND expiry_confirmed_by IS NULL AND expiry_confirmed_at IS NULL)
      OR (expires_on IS NOT NULL AND isfinite(expires_on) AND expiry_precision IS NOT NULL
           AND expiry_origin IS NOT NULL AND expiry_confirmed_by IS NOT NULL
           AND expiry_confirmed_at IS NOT NULL)),
  CHECK (expiry_precision <> 'month' OR extract(day FROM expires_on+1)=1)
);
CREATE INDEX batch_expiry ON app.batches(household_id,expires_on) WHERE deleted_at IS NULL;
CREATE TABLE app.plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  for_account uuid NOT NULL,
  batch_id uuid NOT NULL,
  unit text NOT NULL,
  dose catalog.amount NOT NULL,
  starts_on date NOT NULL,
  ends_on date,
  zone catalog.label NOT NULL,
  every_n_days integer NOT NULL DEFAULT 1 CHECK(every_n_days>0),
  iso_weekdays smallint[] CHECK(cardinality(iso_weekdays)>0 AND
    iso_weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  CHECK(ends_on>=starts_on),
  CHECK(iso_weekdays IS NULL OR every_n_days=1),
  FOREIGN KEY(household_id,for_account) REFERENCES app.members,
  FOREIGN KEY(household_id,batch_id,unit) REFERENCES app.batches(household_id,id,unit),
  UNIQUE(household_id,id,batch_id)
);
CREATE TABLE app.slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  local_time time NOT NULL CHECK(local_time < time '24:00'),
  remind_before_min int CHECK(remind_before_min>=0),
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  FOREIGN KEY(household_id,plan_id,batch_id) REFERENCES app.plans(household_id,id,batch_id),
  UNIQUE(household_id,id,batch_id)
);
CREATE UNIQUE INDEX active_slot ON app.slots(plan_id,local_time) WHERE deleted_at IS NULL;
CREATE TABLE app.occurrences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  slot_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  local_day date NOT NULL,
  due_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','taken','missed','cancelled')),
  marked_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  CHECK((state='pending')=(marked_at IS NULL)),
  FOREIGN KEY(household_id,slot_id,batch_id) REFERENCES app.slots(household_id,id,batch_id),
  UNIQUE(slot_id,local_day),
  UNIQUE(household_id,id,batch_id)
);
CREATE INDEX occurrence_due ON app.occurrences(household_id,due_at);
CREATE TABLE app.movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  command_id uuid NOT NULL,
  line_no int NOT NULL CHECK(line_no>0),
  receipt_item_id uuid,
  occurrence_id uuid,
  kind text NOT NULL CHECK(kind IN ('opening','purchase','take','adjust','reversal')),
  delta numeric NOT NULL CHECK(delta<>0 AND abs(delta)<1e15 AND delta=trunc(delta,6)),
  reverses uuid,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(household_id,batch_id) REFERENCES app.batches(household_id,id),
  FOREIGN KEY(household_id,command_id) REFERENCES sync.commands(household_id,id),
  FOREIGN KEY(household_id,receipt_item_id) REFERENCES app.receipt_items(household_id,id),
  FOREIGN KEY(household_id,occurrence_id,batch_id) REFERENCES app.occurrences(household_id,id,batch_id),
  UNIQUE(household_id,batch_id,id),
  FOREIGN KEY(household_id,batch_id,reverses) REFERENCES app.movements(household_id,batch_id,id),
  UNIQUE(command_id,line_no),
  UNIQUE(reverses),
  CHECK((kind='take')=(occurrence_id IS NOT NULL)),
  CHECK((kind='reversal')=(reverses IS NOT NULL)),
  CHECK(receipt_item_id IS NULL OR kind='purchase'),
  CHECK(kind NOT IN ('purchase','opening') OR delta>0),
  CHECK(kind<>'take' OR delta<0)
);
CREATE UNIQUE INDEX one_take ON app.movements(occurrence_id) WHERE kind='take';
CREATE UNIQUE INDEX one_opening ON app.movements(batch_id) WHERE kind='opening';
CREATE INDEX movement_history ON app.movements(household_id,batch_id,occurred_at);

CREATE FUNCTION app.apply_delta() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind='reversal' AND NOT EXISTS (
    SELECT 1 FROM app.movements WHERE id=NEW.reverses AND delta=-NEW.delta AND kind<>'reversal'
  ) THEN RAISE EXCEPTION 'invalid reversal' USING ERRCODE='23514'; END IF;
  UPDATE app.batches SET balance=balance+NEW.delta
    WHERE household_id=NEW.household_id AND id=NEW.batch_id AND deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'batch unavailable' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
-- AFTER prevents an INSERT ... ON CONFLICT DO NOTHING from changing balance.
CREATE TRIGGER apply_delta AFTER INSERT ON app.movements
  FOR EACH ROW EXECUTE FUNCTION app.apply_delta();

CREATE FUNCTION app.version_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.id<>NEW.id OR OLD.household_id<>NEW.household_id THEN
      RAISE EXCEPTION 'immutable identity' USING ERRCODE='23514';
    END IF;
    NEW.version:=OLD.version+1;
  ELSE NEW.version:=1;
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION sync.record_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE seq bigint; v bigint := 1; action text := 'upsert';
BEGIN
  IF TG_TABLE_NAME <> 'movements' THEN
    v:=NEW.version;
    IF NEW.deleted_at IS NOT NULL THEN action:='delete'; END IF;
  END IF;
  UPDATE app.households SET cursor=cursor+1 WHERE id=NEW.household_id RETURNING cursor INTO seq;
  INSERT INTO sync.changes(household_id,cursor,entity,entity_id,version,kind)
    VALUES(NEW.household_id,seq,TG_TABLE_NAME,NEW.id,v,action);
  RETURN NEW;
END $$;
CREATE FUNCTION app.immutable_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable history' USING ERRCODE='23514'; END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cabinets','places','batches','plans','slots','occurrences',
                            'receipts','receipt_items'] LOOP
    EXECUTE format('CREATE TRIGGER version_row BEFORE INSERT OR UPDATE ON app.%I
                    FOR EACH ROW EXECUTE FUNCTION app.version_row()', t);
    EXECUTE format('CREATE TRIGGER publish_change AFTER INSERT OR UPDATE ON app.%I
                    FOR EACH ROW EXECUTE FUNCTION sync.record_change()', t);
    EXECUTE format('CREATE TRIGGER soft_delete_only BEFORE DELETE ON app.%I
                    FOR EACH ROW EXECUTE FUNCTION app.immutable_event()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['app.movements','ingest.records','catalog.claims',
       'catalog.conflicts','catalog.conflict_claims','catalog.reviews'] LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON %s
                    FOR EACH ROW EXECUTE FUNCTION app.immutable_event()',t);
  END LOOP;
END $$;
CREATE TRIGGER movement_change AFTER INSERT ON app.movements
  FOR EACH ROW EXECUTE FUNCTION sync.record_change();

CREATE FUNCTION app.guard_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='INSERT' AND NEW.balance<>0) OR
     (TG_OP='UPDATE' AND NEW.balance<>OLD.balance AND pg_trigger_depth()=1) THEN
    RAISE EXCEPTION 'use movements' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_batch BEFORE INSERT OR UPDATE ON app.batches
  FOR EACH ROW EXECUTE FUNCTION app.guard_batch();
CREATE FUNCTION app.check_zone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name=NEW.zone) THEN
    RAISE EXCEPTION 'unknown time zone' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER valid_zone BEFORE INSERT OR UPDATE OF zone ON app.plans
  FOR EACH ROW EXECUTE FUNCTION app.check_zone();

-- Transaction-local identity set by trusted server after authentication.
-- Role provisioning is outside this draft. Application role must not own tables.
CREATE FUNCTION app.actor() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('timed.actor',true),'')::uuid
$$;
ALTER TABLE app.accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY self_read ON app.accounts FOR SELECT USING(id=app.actor());
ALTER TABLE app.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY self_profile ON app.profiles USING(account_id=app.actor());
ALTER TABLE app.members ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_membership ON app.members FOR SELECT USING(account_id=app.actor());
CREATE FUNCTION app.allowed(h uuid, writing boolean) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT FROM app.members m JOIN app.accounts a ON a.id=m.account_id
    WHERE m.household_id=h AND m.account_id=app.actor() AND m.revoked_at IS NULL
    AND a.disabled_at IS NULL AND (NOT writing OR m.role IN ('owner','editor')))
$$;
ALTER TABLE app.households ENABLE ROW LEVEL SECURITY;
CREATE POLICY group_read ON app.households FOR SELECT USING(app.allowed(id,false));
CREATE POLICY group_cursor ON app.households FOR UPDATE USING(app.allowed(id,true));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app.cabinets','app.places','app.batches','app.plans','app.slots',
      'app.occurrences','app.receipts','app.receipt_items','app.movements',
      'sync.commands','sync.changes'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_read ON %s FOR SELECT USING(app.allowed(household_id,false))',t);
    EXECUTE format('CREATE POLICY tenant_write ON %s FOR ALL USING(app.allowed(household_id,true))
      WITH CHECK(app.allowed(household_id,true))',t);
  END LOOP;
END $$;
ALTER TABLE sync.conflicts ENABLE ROW LEVEL SECURITY;
CREATE POLICY conflict_read ON sync.conflicts FOR SELECT USING (
  EXISTS (SELECT FROM sync.commands c WHERE c.id=command_id AND c.actor_id=app.actor())
);
CREATE POLICY conflict_write ON sync.conflicts FOR ALL USING (
  EXISTS (SELECT FROM sync.commands c WHERE c.id=command_id AND c.actor_id=app.actor()
    AND app.allowed(c.household_id,true))
);
CREATE POLICY own_command ON sync.commands AS RESTRICTIVE FOR ALL USING(actor_id=app.actor());
COMMIT;
