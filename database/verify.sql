-- Synthetic checks only. Run after schema.sql in an isolated, empty test DB as
-- test administrator with CREATEROLE. All fixtures and grants are rolled back.
-- A filled database is checked by the read-only verify_data.sql instead.
BEGIN;
DO $$ BEGIN
  IF EXISTS(SELECT FROM app.accounts) OR EXISTS(SELECT FROM app.households) THEN
    RAISE EXCEPTION 'verify.sql needs an empty database; use verify_data.sql for a filled one';
  END IF;
END $$;
SET LOCAL plpgsql.check_asserts = on;
DO $test$
DECLARE
  src uuid; imp uuid; rec uuid; prod uuid; pkg uuid; alt uuid; c uuid; f uuid;
  code text := '00000000000017'; rev bigint;
  a uuid := gen_random_uuid(); h uuid := gen_random_uuid(); other uuid := gen_random_uuid();
  kit uuid; place uuid; b uuid; b2 uuid; cmd uuid:=gen_random_uuid(); plan uuid; slot uuid;
  occ uuid; debit uuid; r uuid; pos uuid; before_seq bigint; item uuid; other_item uuid;
BEGIN
  INSERT INTO ingest.sources(code,origin) VALUES('test','synthetic') RETURNING id INTO src;
  INSERT INTO ingest.imports(source_id,file_sha256,parser_version,fetched_at,fresh_until,state)
    VALUES(src,repeat('a',64),'1',now()-interval '1 day',now()+interval '1 day','staging') RETURNING id INTO imp;
  BEGIN
    INSERT INTO ingest.imports(source_id,file_sha256,parser_version,fetched_at)
      VALUES(src,repeat('a',64),'1',now());
    RAISE EXCEPTION 'duplicate import accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  INSERT INTO ingest.records(import_id,relation_name,row_locator,raw,raw_sha256)
    VALUES(imp,'test','1','{}',repeat('b',64)) RETURNING id INTO rec;
  INSERT INTO catalog.products(basis_record) VALUES(rec) RETURNING id INTO prod;
  INSERT INTO catalog.packages(product_id,basis_record) VALUES(prod,rec) RETURNING id INTO pkg;
  INSERT INTO catalog.packages(product_id,basis_record) VALUES(prod,rec) RETURNING id INTO alt;
  INSERT INTO catalog.package_sources(package_id,record_id,is_active) VALUES(pkg,rec,true),(alt,rec,NULL);
  INSERT INTO catalog.registrations(product_id,record_id,country,is_active,valid_from,valid_to)
    VALUES(prod,rec,'KG',true,current_date-1,current_date+1);
  BEGIN
    INSERT INTO catalog.registrations(product_id,record_id,country,valid_from,valid_to)
      VALUES(prod,rec,'KG',current_date,current_date-1);
    RAISE EXCEPTION 'inverted registration accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  ASSERT NOT catalog.valid_gtin14('00000000000000');
  BEGIN
    INSERT INTO catalog.gtin_cases(gtin) VALUES('00000000000018');
    RAISE EXCEPTION 'bad check digit accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO catalog.gtin_cases(gtin) VALUES(code);
  BEGIN
    INSERT INTO catalog.claims(gtin,market,package_id,record_id,raw_code,digits)
      VALUES(code,'KG',pkg,rec,'00000018','00000017');
    RAISE EXCEPTION 'raw code mismatch accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO catalog.claims(gtin,market,package_id,record_id,raw_code,digits)
    VALUES(code,'KG',pkg,rec,'00000017','00000017') RETURNING id INTO c;
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  INSERT INTO catalog.reviews(gtin,market,revision,decision,selected_claim,reviewer_ref,rationale)
    VALUES(code,'KG',1,'approve',c,'fixture','synthetic');
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  UPDATE ingest.sources SET distribution='permitted' WHERE id=src;
  UPDATE ingest.imports SET state='checked' WHERE id=imp;
  BEGIN
    UPDATE ingest.imports SET fresh_until=now()-interval '1 hour',state='published' WHERE id=imp;
    ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
    RAISE EXCEPTION 'rollback expired fixture' USING ERRCODE='Z0001';
  EXCEPTION WHEN SQLSTATE 'Z0001' THEN NULL; END;
  UPDATE ingest.imports SET state='published' WHERE id=imp;
  ASSERT (SELECT count(*) FROM catalog.reviewed_gtins)=1;
  ASSERT NOT (SELECT manual_only FROM catalog.reviewed_gtins);
  BEGIN
    UPDATE ingest.imports SET fresh_until=now()+interval '5 days' WHERE id=imp;
    RAISE EXCEPTION 'published TTL changed';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    UPDATE catalog.registrations SET valid_to=NULL;
    RAISE EXCEPTION 'registration overwritten';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    INSERT INTO catalog.registrations(product_id,record_id,country) VALUES(prod,rec,'KG');
    RAISE EXCEPTION 'published registration appended';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO catalog.claims(gtin,market,package_id,record_id,raw_code,digits)
    VALUES(code,'RU',alt,rec,code,code);
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  INSERT INTO catalog.reviews(gtin,market,revision,decision,selected_claim,reviewer_ref,rationale)
    VALUES(code,'KG',2,'approve',c,'fixture','second witness');
  ASSERT (SELECT manual_only FROM catalog.reviewed_gtins);
  UPDATE catalog.packages SET retired_at=now() WHERE id=pkg;
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  UPDATE ingest.imports SET state='withdrawn' WHERE id=imp;
  BEGIN
    UPDATE ingest.imports SET state='checked' WHERE id=imp;
    RAISE EXCEPTION 'withdrawn release reopened';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO catalog.conflicts(gtin,category,analysis_version,evidence)
    VALUES(code,'test','v1','{}') RETURNING id INTO f;
  INSERT INTO catalog.conflict_claims SELECT code,f,market,id FROM catalog.claims;
  SELECT revision INTO rev FROM catalog.gtin_cases WHERE gtin=code;
  ASSERT rev=5;
  BEGIN
    INSERT INTO catalog.reviews(gtin,market,revision,decision,reviewer_ref,rationale)
      VALUES(code,'RU',2,'defer','fixture','stale');
    RAISE EXCEPTION 'stale revision accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    INSERT INTO catalog.reviews(gtin,market,revision,decision,selected_claim,reviewer_ref,rationale)
      VALUES(code,'RU',rev,'approve',c,'fixture','wrong market');
    RAISE EXCEPTION 'cross-market decision accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  INSERT INTO catalog.reviews(gtin,market,revision,decision,reviewer_ref,rationale)
    VALUES(code,'KG',rev,'block','fixture','test');
  BEGIN
    INSERT INTO catalog.reviews(gtin,market,revision,decision,reviewer_ref,rationale)
      VALUES(code,'KG',rev,'defer','fixture','test');
    RAISE EXCEPTION 'duplicate verdict accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  INSERT INTO app.accounts(id,issuer,subject) VALUES(a,'test','editor');
  INSERT INTO app.households(id,name) VALUES(h,'first'),(other,'second');
  INSERT INTO app.members VALUES(h,a,'editor',NULL);
  INSERT INTO app.cabinets(household_id,name) VALUES(h,'kit') RETURNING id INTO kit;
  INSERT INTO app.places(household_id,cabinet_id,name) VALUES(h,kit,'shelf') RETURNING id INTO place;
  BEGIN
    INSERT INTO app.places(household_id,cabinet_id,name) VALUES(other,kit,'wrong');
    RAISE EXCEPTION 'cross-household FK accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  INSERT INTO catalog.units VALUES('item','count','item');
  INSERT INTO app.items(household_id,display_name,unit) VALUES(h,'manual','item') RETURNING id INTO item;
  INSERT INTO app.items(household_id,display_name,unit) VALUES(h,'other','item') RETURNING id INTO other_item;
  INSERT INTO app.batches(household_id,cabinet_id,place_id,item_id,display_name,unit)
    VALUES(h,kit,place,item,'manual','item') RETURNING id INTO b;
  INSERT INTO app.batches(household_id,cabinet_id,place_id,item_id,display_name,unit)
    VALUES(h,kit,place,item,'manual','item') RETURNING id INTO b2;
  BEGIN
    UPDATE app.batches SET expires_on='2030-02-28' WHERE id=b;
    RAISE EXCEPTION 'unconfirmed date accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  UPDATE app.batches SET expires_on=CASE WHEN id=b THEN date '2030-02-28' ELSE date '2032-02-29' END,
    expiry_precision='month',expiry_origin='manual',expiry_confirmed_by=a,expiry_confirmed_at=now();
  BEGIN
    UPDATE app.batches SET expires_on='2032-02-28' WHERE id=b2;
    RAISE EXCEPTION 'wrong month boundary accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.receipts(household_id,provider,fingerprint)
    VALUES(h,'test',repeat('f',64)) RETURNING id INTO r;
  BEGIN
    INSERT INTO app.receipts(household_id,provider,fingerprint) VALUES(h,'test',repeat('f',64));
    RAISE EXCEPTION 'duplicate receipt accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  INSERT INTO app.receipt_items(household_id,receipt_id,line_no,description)
    VALUES(h,r,1,'unidentified') RETURNING id INTO pos;
  INSERT INTO sync.commands(id,household_id,actor_id,request_hash,status)
    VALUES(cmd,h,a,repeat('e',64),'pending');
  -- From migration 0009 on, the intake history names the command bound to the transaction.
  PERFORM set_config('timed.command',concat(pg_current_xact_id(),':',cmd),true);
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta)
    VALUES(h,b,cmd,1,'opening',3);
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta)
    VALUES(h,b,cmd,1,'adjust',3) ON CONFLICT DO NOTHING;
  ASSERT (SELECT balance FROM app.batches WHERE id=b)=3;
  SELECT cursor INTO before_seq FROM app.households WHERE id=h;
  BEGIN
    INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta)
      VALUES(h,b,cmd,2,'adjust',-4);
    RAISE EXCEPTION 'negative balance accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  ASSERT (SELECT cursor FROM app.households WHERE id=h)=before_seq;
  BEGIN
    UPDATE app.batches SET balance=100 WHERE id=b;
    RAISE EXCEPTION 'direct balance change accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.plans(household_id,for_account,item_id,unit,dose,starts_on,zone)
    VALUES(h,a,item,'item',1,current_date,'Asia/Bishkek') RETURNING id INTO plan;
  BEGIN
    UPDATE app.plans SET zone='Unknown/Test' WHERE id=plan;
    RAISE EXCEPTION 'invalid timezone accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.slots(household_id,plan_id,local_time)
    VALUES(h,plan,'08:00') RETURNING id INTO slot;
  INSERT INTO app.occurrences(household_id,slot_id,local_day,due_at,state,marked_at)
    VALUES(h,slot,current_date,now(),'taken',now()) RETURNING id INTO occ;
  BEGIN
    UPDATE app.plans SET item_id=other_item WHERE id=plan;
    INSERT INTO app.movements(household_id,batch_id,command_id,line_no,occurrence_id,kind,delta)
      VALUES(h,b,cmd,2,occ,'take',-1);
    RAISE EXCEPTION 'unrelated batch accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,occurrence_id,kind,delta)
    VALUES(h,b,cmd,2,occ,'take',-1) RETURNING id INTO debit;
  ASSERT (SELECT balance FROM app.batches WHERE id=b)=2;
  BEGIN
    UPDATE app.movements SET delta=-2 WHERE id=debit;
    RAISE EXCEPTION 'ledger mutation accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    INSERT INTO app.movements(household_id,batch_id,command_id,line_no,occurrence_id,kind,delta)
      VALUES(h,b,cmd,3,occ,'take',-1);
    RAISE EXCEPTION 'duplicate take accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta,reverses)
      VALUES(h,b,cmd,3,'reversal',2,debit);
    RAISE EXCEPTION 'wrong reversal accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta,reverses)
    VALUES(h,b,cmd,3,'reversal',1,debit);
  UPDATE app.occurrences SET state='cancelled' WHERE id=occ;
  ASSERT (SELECT balance FROM app.batches WHERE id=b)=3;
  BEGIN
    DELETE FROM app.movements WHERE id=debit;
    RAISE EXCEPTION 'ledger deletion accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta)
    VALUES(h,b2,cmd,4,'purchase',1);
  INSERT INTO app.occurrences(household_id,slot_id,local_day,due_at,state,marked_at)
    VALUES(h,slot,current_date+1,now()+interval '1 day','taken',now()) RETURNING id INTO occ;
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,occurrence_id,kind,delta)
    VALUES(h,b2,cmd,5,occ,'take',-1);
  UPDATE sync.commands SET status='applied' WHERE id=cmd;
  SET CONSTRAINTS ALL IMMEDIATE;
  BEGIN
    -- A live command leaves the ledger as the only possible reason for the refusal.
    INSERT INTO sync.commands(id,household_id,actor_id,request_hash,status)
      VALUES(debit,h,a,repeat('d',64),'pending');
    PERFORM set_config('timed.command',concat(pg_current_xact_id(),':',debit),true);
    UPDATE app.occurrences SET state='missed' WHERE id=occ;
    RAISE EXCEPTION 'unbalanced intake accepted';
  EXCEPTION WHEN check_violation THEN ASSERT SQLERRM='intake and ledger disagree', SQLERRM; END;
  BEGIN
    UPDATE sync.commands SET status='pending' WHERE id=cmd;
    RAISE EXCEPTION 'reopened terminal command';
  EXCEPTION WHEN check_violation THEN NULL; END;
  ASSERT (SELECT balance FROM app.batches WHERE id=b2)=0;
  ASSERT (SELECT count(*) FROM app.plans)=1;
  BEGIN
    UPDATE app.batches SET deleted_at=now() WHERE id=b;
    RAISE EXCEPTION 'nonempty batch archived';
  EXCEPTION WHEN check_violation THEN NULL; END;
  UPDATE app.batches SET deleted_at=now() WHERE id=b2;
  ASSERT EXISTS(SELECT FROM sync.changes WHERE entity_id=b2 AND kind='delete' AND version=5);
  ASSERT (SELECT count(*) FROM sync.changes WHERE household_id=h) =
    (SELECT cursor FROM app.households WHERE id=h);
  PERFORM app.bind_actor(a);
  INSERT INTO app.profiles(account_id,display_name) VALUES(a,'test profile');
  INSERT INTO app.accounts(issuer,subject) VALUES('test','family') RETURNING id INTO a;
  INSERT INTO app.members VALUES(h,a,'editor',NULL);
  PERFORM set_config('fixture.second',a::text,true);
  PERFORM set_config('fixture.owner',app.actor()::text,true);
END $test$;

SET LOCAL ROLE timed_runtime;
DO $$ DECLARE h uuid; b uuid; cmd uuid:=gen_random_uuid(); BEGIN
  ASSERT (SELECT count(*) FROM app.households)=1;
  SELECT id INTO h FROM app.households;
  PERFORM app.lock_group(h);
  SELECT id INTO b FROM app.batches WHERE deleted_at IS NULL;
  SET CONSTRAINTS ALL DEFERRED;
  INSERT INTO sync.commands(id,household_id,actor_id,request_hash,status)
    VALUES(cmd,h,app.actor(),repeat('c',64),'pending');
  BEGIN
    PERFORM sync.expect_version(b,0);
    INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta)
      VALUES(h,b,cmd,1,'adjust',1);
    RAISE EXCEPTION 'stale movement accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  PERFORM sync.expect_version(b,version) FROM app.batches WHERE id=b;
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,kind,delta)
    VALUES(h,b,cmd,1,'adjust',1);
  BEGIN
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION 'movement committed with pending command';
  EXCEPTION WHEN check_violation THEN NULL; END;
  UPDATE sync.commands SET status='applied' WHERE id=cmd;
  SET CONSTRAINTS ALL IMMEDIATE;
  ASSERT (SELECT balance FROM app.batches WHERE id=b)=4;
  PERFORM sync.expect_version(id,version) FROM app.batches WHERE deleted_at IS NULL;
  UPDATE app.batches SET display_name='edited' WHERE deleted_at IS NULL;
  ASSERT FOUND;
  BEGIN
    UPDATE app.batches SET display_name='stale' WHERE deleted_at IS NULL;
    RAISE EXCEPTION 'stale version accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  BEGIN
    UPDATE app.batches SET balance=0;
    RAISE EXCEPTION 'runtime balance update accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM app.erase_account(app.actor());
    RAISE EXCEPTION 'runtime allowed to purge';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM app.bind_actor(current_setting('fixture.second')::uuid);
    RAISE EXCEPTION 'actor replaced mid-transaction';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  ASSERT (SELECT count(*) FROM app.occurrences)=2;
  ASSERT EXISTS(SELECT FROM sync.changes WHERE entity='occurrences');
END $$;
RESET ROLE;
-- Only test administrator switches context within the fixture transaction.
SELECT set_config('timed.actor',current_setting('fixture.second'),true);
SET LOCAL ROLE timed_runtime;
DO $$ BEGIN
  ASSERT NOT EXISTS(SELECT FROM app.occurrences);
  ASSERT NOT EXISTS(SELECT FROM app.slots);
  ASSERT NOT EXISTS(SELECT FROM app.plans);
  ASSERT NOT EXISTS(SELECT FROM app.movements WHERE kind IN ('take','reversal'));
  ASSERT NOT EXISTS(SELECT FROM sync.changes WHERE entity IN ('plans','slots','occurrences'));
  ASSERT NOT EXISTS(SELECT FROM sync.changes WHERE entity='movements' AND
    entity_id NOT IN (SELECT id FROM app.movements));
END $$;
RESET ROLE;
DO $$ DECLARE old_epoch bigint; BEGIN
  SELECT access_epoch INTO old_epoch FROM app.households WHERE id=(SELECT household_id FROM app.plans);
  UPDATE app.plans SET visibility='family';
  ASSERT (SELECT access_epoch FROM app.households WHERE id=(SELECT household_id FROM app.plans))=old_epoch+1;
END $$;
SET LOCAL ROLE timed_runtime;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM app.occurrences)=2;
  UPDATE app.plans SET visibility='private';
  ASSERT NOT FOUND;
END $$;
RESET ROLE;
UPDATE app.plans SET visibility='private';
UPDATE app.members SET role='reader' WHERE account_id=app.actor();
SET LOCAL ROLE timed_runtime;
DO $$ BEGIN
  ASSERT NOT EXISTS(SELECT FROM app.occurrences);
  ASSERT (SELECT count(*) FROM app.batches)=2;
  UPDATE app.batches SET display_name='denied';
  ASSERT NOT FOUND;
END $$;
RESET ROLE;
UPDATE app.members SET revoked_at=now() WHERE account_id=app.actor();
SET LOCAL ROLE timed_runtime;
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM app.batches); END $$;
RESET ROLE;
DO $$ BEGIN
  BEGIN
    UPDATE app.members SET role='owner' WHERE account_id=current_setting('fixture.owner')::uuid;
    PERFORM app.erase_account(current_setting('fixture.owner')::uuid);
    RAISE EXCEPTION 'last family owner erased';
  EXCEPTION WHEN check_violation THEN NULL; END;
  ASSERT EXISTS(SELECT FROM app.profiles);
END $$;
INSERT INTO app.households(name,personal_owner)
  VALUES('personal',current_setting('fixture.owner')::uuid);
INSERT INTO app.members(household_id,account_id,role)
  SELECT id,personal_owner,'owner' FROM app.households WHERE personal_owner IS NOT NULL;
INSERT INTO app.cabinets(household_id,name)
  SELECT id,'personal' FROM app.households WHERE personal_owner IS NOT NULL;
SET LOCAL ROLE timed_privacy;
SELECT app.erase_account(current_setting('fixture.owner')::uuid);
SELECT app.erase_account(current_setting('fixture.owner')::uuid);
RESET ROLE;
DO $$ BEGIN
  ASSERT NOT EXISTS(SELECT FROM app.profiles);
  ASSERT NOT EXISTS(SELECT FROM app.plans);
  ASSERT NOT EXISTS(SELECT FROM app.occurrences);
  ASSERT NOT EXISTS(SELECT FROM app.households WHERE personal_owner IS NOT NULL);
  ASSERT EXISTS(SELECT FROM app.accounts WHERE issuer IS NULL AND subject IS NULL AND erased_at IS NOT NULL);
  ASSERT NOT EXISTS(SELECT FROM app.movements WHERE occurrence_id IS NOT NULL);
  ASSERT (SELECT sum(delta) FROM app.movements)=4;
END $$;
ROLLBACK;
