-- TiMed / PostgreSQL 17. Review draft for a new, empty database.
-- Isolated installation: dedicated owner with CREATEROLE, fresh role names.
BEGIN;
CREATE ROLE timed_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_privacy NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_import NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_review NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE timed_publish NOLOGIN NOSUPERUSER NOBYPASSRLS;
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
  fresh_until timestamptz,
  CHECK (fresh_until IS NULL OR (isfinite(fresh_until) AND fresh_until>fetched_at)),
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
  retired_at timestamptz,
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
CREATE FUNCTION catalog.advance_case() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE catalog.gtin_cases SET revision=revision+1, updated_at=clock_timestamp()
   WHERE gtin=NEW.gtin;
  RETURN NEW;
END $$;
CREATE FUNCTION catalog.check_review() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
 JOIN catalog.packages active_package ON active_package.id=c.package_id
 JOIN catalog.package_sources ps ON (ps.package_id,ps.record_id)=(c.package_id,c.record_id)
 JOIN ingest.records x ON x.id=c.record_id
 JOIN ingest.imports i ON i.id=x.import_id
 JOIN ingest.sources s ON s.id=i.source_id
 WHERE r.decision='approve' AND i.state='published' AND s.distribution='permitted'
   AND i.fetched_at<=statement_timestamp() AND i.fresh_until>statement_timestamp()
   AND active_package.retired_at IS NULL
   AND ps.is_active IS TRUE
   AND EXISTS (
     SELECT FROM catalog.packages p
     JOIN catalog.registrations reg ON reg.product_id=p.product_id
       AND (reg.package_id IS NULL OR reg.package_id=p.id)
     JOIN ingest.records rr ON rr.id=reg.record_id
     WHERE p.id=c.package_id AND reg.country=c.market AND rr.import_id=i.id
       AND reg.is_active IS TRUE AND reg.valid_from<=CURRENT_DATE
       AND reg.valid_to>=CURRENT_DATE);

-- A withdrawn snapshot and a retired package cannot be reactivated.
CREATE FUNCTION catalog.guard_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='imports' THEN
    IF NEW.state='published' AND (OLD.state<>'checked' OR NEW.fresh_until IS NULL) THEN
      RAISE EXCEPTION 'checked snapshot and expiry required' USING ERRCODE='23514';
    END IF;
    IF OLD.state='withdrawn' OR
       (OLD.state='published' AND (NEW.state<>'withdrawn' OR
          (to_jsonb(NEW)-'state')<>(to_jsonb(OLD)-'state'))) THEN
      RAISE EXCEPTION 'published snapshot is immutable' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.retired_at IS NOT NULL OR NEW.retired_at IS NULL OR
        (to_jsonb(NEW)-'retired_at')<>(to_jsonb(OLD)-'retired_at') THEN
    RAISE EXCEPTION 'create a new package revision' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER snapshot_state BEFORE UPDATE ON ingest.imports
  FOR EACH ROW EXECUTE FUNCTION catalog.guard_release();
CREATE TRIGGER retire_only BEFORE UPDATE ON catalog.packages
  FOR EACH ROW EXECUTE FUNCTION catalog.guard_release();

CREATE FUNCTION ingest.require_staging() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot uuid;
BEGIN
  IF TG_TABLE_NAME='records' THEN snapshot:=NEW.import_id;
  ELSE SELECT import_id INTO snapshot FROM ingest.records WHERE id=NEW.record_id;
  END IF;
  PERFORM 1 FROM ingest.imports WHERE id=snapshot AND state='staging' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'snapshot sealed' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER staging_input BEFORE INSERT ON ingest.records
  FOR EACH ROW EXECUTE FUNCTION ingest.require_staging();
CREATE TRIGGER staging_registration BEFORE INSERT ON catalog.registrations
  FOR EACH ROW EXECUTE FUNCTION ingest.require_staging();
CREATE TRIGGER staging_package BEFORE INSERT ON catalog.package_sources
  FOR EACH ROW EXECUTE FUNCTION ingest.require_staging();

CREATE TABLE app.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer catalog.label,
  subject catalog.label,
  disabled_at timestamptz,
  erased_at timestamptz,
  CHECK ((issuer IS NOT NULL AND subject IS NOT NULL AND erased_at IS NULL) OR
         (issuer IS NULL AND subject IS NULL AND erased_at IS NOT NULL AND disabled_at IS NOT NULL)),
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
  access_epoch bigint NOT NULL DEFAULT 1 CHECK(access_epoch>0),
  personal_owner uuid UNIQUE REFERENCES app.accounts,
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
-- Explicitly selected household item; GTIN and name do not imply equivalence.
CREATE TABLE app.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL REFERENCES app.households,
  display_name catalog.label NOT NULL,
  unit text NOT NULL REFERENCES catalog.units,
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  UNIQUE(household_id,id,unit)
);
CREATE TABLE app.batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  cabinet_id uuid NOT NULL,
  place_id uuid NOT NULL,
  item_id uuid NOT NULL,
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
  FOREIGN KEY(household_id,item_id,unit) REFERENCES app.items(household_id,id,unit),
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
  item_id uuid NOT NULL,
  visibility text NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','family')),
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
  FOREIGN KEY(household_id,item_id,unit) REFERENCES app.items(household_id,id,unit),
  UNIQUE(household_id,id)
);
CREATE TABLE app.slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  local_time time NOT NULL CHECK(local_time < time '24:00'),
  remind_before_min int CHECK(remind_before_min>=0),
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  FOREIGN KEY(household_id,plan_id) REFERENCES app.plans(household_id,id),
  UNIQUE(household_id,id)
);
CREATE UNIQUE INDEX active_slot ON app.slots(plan_id,local_time) WHERE deleted_at IS NULL;
CREATE TABLE app.occurrences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id uuid NOT NULL,
  slot_id uuid NOT NULL,
  local_day date NOT NULL,
  due_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','taken','missed','cancelled')),
  marked_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  CHECK((state='pending')=(marked_at IS NULL)),
  FOREIGN KEY(household_id,slot_id) REFERENCES app.slots(household_id,id),
  UNIQUE(slot_id,local_day),
  UNIQUE(household_id,id)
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
  FOREIGN KEY(household_id,occurrence_id) REFERENCES app.occurrences(household_id,id)
    ON DELETE SET NULL (occurrence_id),
  UNIQUE(household_id,batch_id,id),
  FOREIGN KEY(household_id,batch_id,reverses) REFERENCES app.movements(household_id,batch_id,id),
  UNIQUE(command_id,line_no),
  UNIQUE(reverses),
  CHECK(kind='take' OR occurrence_id IS NULL),
  CHECK((kind='reversal')=(reverses IS NOT NULL)),
  CHECK(receipt_item_id IS NULL OR kind='purchase'),
  CHECK(kind NOT IN ('purchase','opening') OR delta>0),
  CHECK(kind<>'take' OR delta<0)
);
CREATE UNIQUE INDEX one_take ON app.movements(occurrence_id) WHERE kind='take';
CREATE UNIQUE INDEX one_opening ON app.movements(batch_id) WHERE kind='opening';
CREATE INDEX movement_history ON app.movements(household_id,batch_id,occurred_at);

CREATE FUNCTION app.apply_delta() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM 1 FROM sync.commands WHERE household_id=NEW.household_id AND id=NEW.command_id
    AND status='pending' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'command not pending' USING ERRCODE='23514'; END IF;
  IF NEW.kind='take' AND NOT EXISTS (
    SELECT FROM app.occurrences o JOIN app.slots s ON s.id=o.slot_id
    JOIN app.plans p ON p.id=s.plan_id JOIN app.batches b ON b.id=NEW.batch_id
    JOIN sync.commands c ON c.id=NEW.command_id
    WHERE o.id=NEW.occurrence_id AND o.household_id=NEW.household_id
      AND p.for_account=c.actor_id AND p.item_id=b.item_id AND p.unit=b.unit
      AND p.dose=-NEW.delta AND o.deleted_at IS NULL AND s.deleted_at IS NULL
      AND p.deleted_at IS NULL AND o.state='taken'
  ) THEN RAISE EXCEPTION 'invalid intake allocation' USING ERRCODE='23514'; END IF;
  IF NEW.kind='opening' AND EXISTS(
     SELECT FROM app.movements m WHERE m.batch_id=NEW.batch_id AND m.id<>NEW.id
  ) THEN RAISE EXCEPTION 'opening must be first' USING ERRCODE='23514'; END IF;
  IF NEW.kind='reversal' AND NOT EXISTS (
    SELECT FROM app.movements m JOIN sync.commands orig ON orig.id=m.command_id
    JOIN sync.commands cur ON cur.id=NEW.command_id
    WHERE m.id=NEW.reverses AND m.delta=-NEW.delta AND m.kind<>'reversal'
      AND (m.kind<>'take' OR (m.occurrence_id IS NOT NULL AND orig.actor_id=cur.actor_id))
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
    IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID)) AND
       current_setting('timed.expected',true) IS DISTINCT FROM
         concat(pg_current_xact_id(),':',OLD.id,':',OLD.version) THEN
      RAISE EXCEPTION 'expected version mismatch' USING ERRCODE='40001';
    END IF;
    IF OLD.deleted_at IS NOT NULL OR NEW.version<>OLD.version THEN
      RAISE EXCEPTION 'deleted or forged version' USING ERRCODE='23514';
    END IF;
    IF OLD.id<>NEW.id OR OLD.household_id<>NEW.household_id THEN
      RAISE EXCEPTION 'immutable identity' USING ERRCODE='23514';
    END IF;
    NEW.version:=OLD.version+1;
  ELSE NEW.version:=1;
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION sync.record_change() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
BEGIN
  IF TG_TABLE_SCHEMA='app' AND current_user=pg_get_userbyid(
      (SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID))
      AND current_setting('timed.purging',true)='yes' THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF TG_TABLE_NAME='movements' AND NEW.occurrence_id IS NULL AND
       (to_jsonb(NEW)-'occurrence_id')=(to_jsonb(OLD)-'occurrence_id') THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'immutable history' USING ERRCODE='23514';
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cabinets','places','items','batches','plans','slots','occurrences',
                            'receipts','receipt_items'] LOOP
    EXECUTE format('CREATE TRIGGER version_row BEFORE INSERT OR UPDATE ON app.%I
                    FOR EACH ROW EXECUTE FUNCTION app.version_row()', t);
    EXECUTE format('CREATE TRIGGER publish_change AFTER INSERT OR UPDATE ON app.%I
                    FOR EACH ROW EXECUTE FUNCTION sync.record_change()', t);
    EXECUTE format('CREATE TRIGGER soft_delete_only BEFORE DELETE ON app.%I
                    FOR EACH ROW EXECUTE FUNCTION app.immutable_event()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['app.movements','ingest.records','catalog.claims','catalog.products',
       'catalog.package_sources','catalog.trade_names','catalog.composition','catalog.package_makers','catalog.registrations',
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
     (TG_OP='UPDATE' AND (NEW.unit<>OLD.unit OR NEW.item_id<>OLD.item_id OR
       NEW.package_id IS DISTINCT FROM OLD.package_id OR
       (NEW.balance<>OLD.balance AND pg_trigger_depth()=1))) OR
     (NEW.deleted_at IS NOT NULL AND NEW.balance<>0) THEN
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

-- Trusted server only. A session-level setting from a prior transaction is ignored.
CREATE FUNCTION app.bind_actor(a uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('timed.xid',true)=pg_current_xact_id()::text THEN
    RAISE EXCEPTION 'already bound' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('timed.actor',a::text,true);
  PERFORM set_config('timed.xid',pg_current_xact_id()::text,true);
END $$;
CREATE FUNCTION app.actor() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_setting('timed.xid',true)=pg_current_xact_id_if_assigned()::text
    THEN nullif(current_setting('timed.actor',true),'')::uuid END
$$;
CREATE FUNCTION sync.expect_version(entity uuid, version bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('timed.expected',concat(pg_current_xact_id(),':',entity,':',version),true);
END
$$;
CREATE FUNCTION app.expect_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v bigint;
BEGIN
  IF current_user<>pg_get_userbyid((SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID)) THEN
    SELECT version INTO v FROM app.batches WHERE id=NEW.batch_id AND
      household_id=NEW.household_id AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND OR current_setting('timed.expected',true) IS DISTINCT FROM
       concat(pg_current_xact_id(),':',NEW.batch_id,':',v) THEN
      RAISE EXCEPTION 'stale stock' USING ERRCODE='40001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER expected_stock BEFORE INSERT ON app.movements
  FOR EACH ROW EXECUTE FUNCTION app.expect_stock();
ALTER TABLE app.accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY self_read ON app.accounts FOR SELECT USING(id=app.actor() AND disabled_at IS NULL);
ALTER TABLE app.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY self_profile ON app.profiles USING(account_id=app.actor()
  AND EXISTS(SELECT FROM app.accounts WHERE id=app.actor()));
ALTER TABLE app.members ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_membership ON app.members FOR SELECT USING(account_id=app.actor()
  AND revoked_at IS NULL AND EXISTS(SELECT FROM app.accounts WHERE id=app.actor()));
CREATE FUNCTION app.allowed(h uuid, writing boolean) RETURNS boolean LANGUAGE sql STABLE
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM app.members m JOIN app.accounts a ON a.id=m.account_id
    JOIN app.households g ON g.id=m.household_id
    WHERE m.household_id=h AND m.account_id=app.actor() AND m.revoked_at IS NULL
    AND g.archived_at IS NULL AND (g.personal_owner IS NULL OR g.personal_owner=m.account_id)
    AND a.disabled_at IS NULL AND (NOT writing OR m.role IN ('owner','editor')))
$$;
ALTER TABLE app.households ENABLE ROW LEVEL SECURITY;
CREATE POLICY group_read ON app.households FOR SELECT USING(app.allowed(id,false));
-- Lock the ACL boundary before writing. Membership/visibility changes also lock
-- this row via sync.bump_access. Call in READ COMMITTED before the command.
CREATE FUNCTION app.lock_group(h uuid) RETURNS void LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM 1 FROM app.households WHERE id=h FOR UPDATE;
  IF NOT FOUND OR NOT app.allowed(h,true) THEN
    RAISE EXCEPTION 'access denied' USING ERRCODE='42501';
  END IF;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app.cabinets','app.places','app.items','app.batches','app.plans','app.slots',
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
CREATE POLICY pending_only ON sync.commands AS RESTRICTIVE FOR INSERT WITH CHECK(status='pending');

-- The subject alone can edit a plan; sharing never delegates write permission.
CREATE POLICY plan_scope ON app.plans AS RESTRICTIVE FOR ALL
  USING(for_account=app.actor() OR visibility='family') WITH CHECK(for_account=app.actor());
CREATE POLICY plan_owner ON app.plans AS RESTRICTIVE FOR UPDATE USING(for_account=app.actor());
CREATE POLICY slot_scope ON app.slots AS RESTRICTIVE FOR ALL
  USING(EXISTS(SELECT FROM app.plans p WHERE p.id=plan_id))
  WITH CHECK(EXISTS(SELECT FROM app.plans p WHERE p.id=plan_id AND p.for_account=app.actor()));
CREATE POLICY slot_owner ON app.slots AS RESTRICTIVE FOR UPDATE
  USING(EXISTS(SELECT FROM app.plans p WHERE p.id=plan_id AND p.for_account=app.actor()));
CREATE POLICY event_scope ON app.occurrences AS RESTRICTIVE FOR ALL
  USING(EXISTS(SELECT FROM app.slots s WHERE s.id=slot_id))
  WITH CHECK(EXISTS(SELECT FROM app.slots s JOIN app.plans p ON p.id=s.plan_id
                    WHERE s.id=slot_id AND p.for_account=app.actor()));
CREATE POLICY event_owner ON app.occurrences AS RESTRICTIVE FOR UPDATE
  USING(EXISTS(SELECT FROM app.slots s JOIN app.plans p ON p.id=s.plan_id
               WHERE s.id=slot_id AND p.for_account=app.actor()));
CREATE POLICY movement_scope ON app.movements AS RESTRICTIVE FOR ALL
  USING(kind NOT IN ('take','reversal') OR EXISTS(
    SELECT FROM sync.commands c WHERE c.id=command_id AND c.actor_id=app.actor()))
  WITH CHECK(EXISTS(SELECT FROM sync.commands c WHERE c.id=command_id
                    AND c.actor_id=app.actor() AND c.status='pending'));
CREATE POLICY change_scope ON sync.changes AS RESTRICTIVE FOR SELECT USING (
  CASE entity
    WHEN 'plans' THEN EXISTS(SELECT FROM app.plans p WHERE p.id=entity_id)
    WHEN 'slots' THEN EXISTS(SELECT FROM app.slots s WHERE s.id=entity_id)
    WHEN 'occurrences' THEN EXISTS(SELECT FROM app.occurrences o WHERE o.id=entity_id)
    WHEN 'movements' THEN EXISTS(SELECT FROM app.movements m WHERE m.id=entity_id)
    ELSE entity IN ('cabinets','places','items','batches','receipts','receipt_items')
  END
);

CREATE FUNCTION sync.bump_access() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE app.households SET access_epoch=access_epoch+1 WHERE id=NEW.household_id;
  RETURN NEW;
END $$;
CREATE TRIGGER plan_privacy AFTER UPDATE OF visibility ON app.plans
  FOR EACH ROW WHEN (OLD.visibility<>NEW.visibility) EXECUTE FUNCTION sync.bump_access();
CREATE TRIGGER membership_change AFTER INSERT OR UPDATE ON app.members
  FOR EACH ROW EXECUTE FUNCTION sync.bump_access();

CREATE FUNCTION app.check_intake() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target uuid; actual text; debited boolean;
BEGIN
  IF TG_TABLE_NAME='occurrences' THEN target:=NEW.id;
  ELSIF NEW.kind='take' THEN target:=NEW.occurrence_id;
  ELSIF NEW.kind='reversal' THEN
    SELECT occurrence_id INTO target FROM app.movements WHERE id=NEW.reverses;
  ELSE RETURN NULL; END IF;
  SELECT state INTO actual FROM app.occurrences WHERE id=target FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT EXISTS(SELECT FROM app.movements m WHERE m.occurrence_id=target
    AND NOT EXISTS(SELECT FROM app.movements r WHERE r.reverses=m.id)) INTO debited;
  IF (actual='taken')<>debited THEN
    RAISE EXCEPTION 'intake and ledger disagree' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER check_intake AFTER INSERT OR UPDATE ON app.occurrences
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_intake();
CREATE CONSTRAINT TRIGGER check_debit AFTER INSERT ON app.movements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.check_intake();

CREATE FUNCTION sync.command_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status<>'pending' OR NEW.status='pending' OR
     (to_jsonb(OLD)-'status')<>(to_jsonb(NEW)-'status') THEN
    RAISE EXCEPTION 'immutable command' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER terminal_command BEFORE UPDATE ON sync.commands
  FOR EACH ROW EXECUTE FUNCTION sync.command_guard();
CREATE FUNCTION sync.check_outcome() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS(SELECT FROM app.movements m JOIN sync.commands c ON c.id=m.command_id
            WHERE m.command_id=NEW.command_id AND c.status<>'applied') THEN
    RAISE EXCEPTION 'movement requires applied command' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER movement_outcome AFTER INSERT ON app.movements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sync.check_outcome();

-- Only the privacy service may call this routine. A shared ledger retains
-- a disabled, unlinked actor tombstone. Personal workspaces are purged.
CREATE FUNCTION app.erase_account(target uuid) RETURNS void LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE own uuid;
BEGIN
  PERFORM 1 FROM app.accounts WHERE id=target AND erased_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM app.households g JOIN app.members m ON g.id=m.household_id
    WHERE m.account_id=target ORDER BY g.id FOR UPDATE OF g;
  SELECT id INTO own FROM app.households WHERE personal_owner=target FOR UPDATE;
  IF EXISTS(SELECT FROM app.members m WHERE m.account_id=target AND m.role='owner'
    AND m.revoked_at IS NULL AND m.household_id IS DISTINCT FROM own
    AND NOT EXISTS(SELECT FROM app.members n WHERE n.household_id=m.household_id
      AND n.role='owner' AND n.account_id<>target AND n.revoked_at IS NULL)) THEN
    RAISE EXCEPTION 'transfer group ownership first' USING ERRCODE='23514';
  END IF;
  PERFORM set_config('timed.purging','yes',true);
  UPDATE app.accounts SET disabled_at=now(),erased_at=now(),issuer=NULL,subject=NULL WHERE id=target;
  DELETE FROM app.profiles WHERE account_id=target;
  UPDATE app.members SET revoked_at=now() WHERE account_id=target;
  DELETE FROM sync.conflicts WHERE command_id IN
    (SELECT id FROM sync.commands WHERE actor_id=target OR household_id=own);
  DELETE FROM app.movements WHERE household_id=own;
  DELETE FROM app.occurrences WHERE household_id=own OR slot_id IN
    (SELECT s.id FROM app.slots s JOIN app.plans p ON p.id=s.plan_id WHERE p.for_account=target);
  DELETE FROM app.slots WHERE household_id=own OR plan_id IN
    (SELECT id FROM app.plans WHERE for_account=target);
  DELETE FROM app.plans WHERE for_account=target OR household_id=own;
  DELETE FROM sync.changes WHERE household_id=own;
  DELETE FROM sync.commands WHERE household_id=own;
  DELETE FROM app.receipt_items WHERE household_id=own;
  DELETE FROM app.receipts WHERE household_id=own;
  DELETE FROM app.batches WHERE household_id=own;
  DELETE FROM app.items WHERE household_id=own;
  DELETE FROM app.places WHERE household_id=own;
  DELETE FROM app.cabinets WHERE household_id=own;
  DELETE FROM app.members WHERE household_id=own;
  DELETE FROM app.households WHERE id=own;
  PERFORM set_config('timed.purging','no',true);
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app,sync,catalog,ingest FROM PUBLIC;
GRANT USAGE ON SCHEMA app,sync,catalog TO timed_runtime;
GRANT EXECUTE ON FUNCTION app.bind_actor(uuid),app.actor(),app.allowed(uuid,boolean) TO timed_runtime;
GRANT EXECUTE ON FUNCTION app.lock_group(uuid) TO timed_runtime;
GRANT EXECUTE ON FUNCTION sync.expect_version(uuid,bigint) TO timed_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA app,sync TO timed_runtime;
GRANT SELECT ON catalog.units,catalog.reviewed_gtins TO timed_runtime;
GRANT INSERT ON app.items,app.cabinets,app.places,app.batches,app.plans,app.slots,
  app.occurrences,app.receipts,app.receipt_items,app.movements,sync.commands,sync.conflicts TO timed_runtime;
GRANT UPDATE(visibility,ends_on,deleted_at) ON app.plans TO timed_runtime;
GRANT UPDATE(remind_before_min,deleted_at) ON app.slots TO timed_runtime;
GRANT UPDATE(state,marked_at) ON app.occurrences TO timed_runtime;
GRANT UPDATE(display_name,place_id,expires_on,expiry_precision,expiry_origin,
  expiry_confirmed_by,expiry_confirmed_at,deleted_at) ON app.batches TO timed_runtime;
GRANT UPDATE(status) ON sync.commands TO timed_runtime;
GRANT USAGE ON SCHEMA app TO timed_privacy;
GRANT EXECUTE ON FUNCTION app.erase_account(uuid) TO timed_privacy;
GRANT USAGE ON SCHEMA ingest,catalog TO timed_import,timed_review;
GRANT INSERT(source_id,file_sha256,upstream_sha256,published_on,source_version,parser_version,fetched_at)
  ON ingest.imports TO timed_import;
GRANT SELECT ON ALL TABLES IN SCHEMA ingest,catalog TO timed_import,timed_review;
GRANT INSERT ON ingest.records,ingest.staging,catalog.claims,
  catalog.conflicts,catalog.conflict_claims,catalog.packages,catalog.package_sources,
  catalog.products,catalog.trade_names,catalog.composition,catalog.registrations,
  catalog.package_makers TO timed_import;
GRANT INSERT(gtin) ON catalog.gtin_cases TO timed_import;
GRANT EXECUTE ON FUNCTION catalog.valid_gtin14(text) TO timed_import;
GRANT INSERT ON catalog.reviews TO timed_review;
GRANT USAGE ON SCHEMA ingest,catalog TO timed_publish;
GRANT SELECT ON ingest.imports,ingest.sources,catalog.packages,catalog.reviewed_gtins TO timed_publish;
GRANT UPDATE(state,fresh_until) ON ingest.imports TO timed_publish;
GRANT UPDATE(retired_at) ON catalog.packages TO timed_publish;
COMMIT;
