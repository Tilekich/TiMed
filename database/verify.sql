-- Synthetic checks only. Run after schema.sql in an isolated, empty test DB as
-- test administrator with CREATEROLE. All fixtures and grants are rolled back.
BEGIN;
SET LOCAL plpgsql.check_asserts = on;
DO $test$
DECLARE
  src uuid; imp uuid; rec uuid; prod uuid; pkg uuid; alt uuid; c uuid; f uuid;
  code text := '00000000000017'; rev bigint;
  a uuid := gen_random_uuid(); h uuid := gen_random_uuid(); other uuid := gen_random_uuid();
  kit uuid; place uuid; b uuid; b2 uuid; cmd uuid:=gen_random_uuid(); plan uuid; slot uuid;
  occ uuid; debit uuid; r uuid; pos uuid; before_seq bigint;
BEGIN
  INSERT INTO ingest.sources(code,origin) VALUES('test','synthetic') RETURNING id INTO src;
  INSERT INTO ingest.imports(source_id,file_sha256,parser_version,fetched_at,state)
    VALUES(src,repeat('a',64),'1',now(),'published') RETURNING id INTO imp;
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
  ASSERT (SELECT count(*) FROM catalog.reviewed_gtins)=1;
  ASSERT NOT (SELECT manual_only FROM catalog.reviewed_gtins);
  UPDATE catalog.registrations SET valid_to=NULL;
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  UPDATE catalog.registrations SET valid_to=current_date+1;
  INSERT INTO catalog.claims(gtin,market,package_id,record_id,raw_code,digits)
    VALUES(code,'RU',alt,rec,code,code);
  ASSERT NOT EXISTS(SELECT FROM catalog.reviewed_gtins);
  INSERT INTO catalog.reviews(gtin,market,revision,decision,selected_claim,reviewer_ref,rationale)
    VALUES(code,'KG',2,'approve',c,'fixture','second witness');
  ASSERT (SELECT manual_only FROM catalog.reviewed_gtins);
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
  INSERT INTO app.batches(household_id,cabinet_id,place_id,display_name,unit)
    VALUES(h,kit,place,'manual','item') RETURNING id INTO b;
  INSERT INTO app.batches(household_id,cabinet_id,place_id,display_name,unit)
    VALUES(h,kit,place,'manual','item') RETURNING id INTO b2;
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
  INSERT INTO app.plans(household_id,for_account,batch_id,unit,dose,starts_on,zone)
    VALUES(h,a,b,'item',1,current_date,'Asia/Bishkek') RETURNING id INTO plan;
  BEGIN
    UPDATE app.plans SET zone='Unknown/Test' WHERE id=plan;
    RAISE EXCEPTION 'invalid timezone accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO app.slots(household_id,plan_id,batch_id,local_time)
    VALUES(h,plan,b,'08:00') RETURNING id INTO slot;
  INSERT INTO app.occurrences(household_id,slot_id,batch_id,local_day,due_at,state,marked_at)
    VALUES(h,slot,b,current_date,now(),'taken',now()) RETURNING id INTO occ;
  INSERT INTO app.movements(household_id,batch_id,command_id,line_no,occurrence_id,kind,delta)
    VALUES(h,b,cmd,2,occ,'take',-1) RETURNING id INTO debit;
  ASSERT (SELECT balance FROM app.batches WHERE id=b)=2;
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
  UPDATE app.batches SET deleted_at=now() WHERE id=b2;
  ASSERT EXISTS(SELECT FROM sync.changes WHERE entity_id=b2 AND kind='delete' AND version=3);
  ASSERT (SELECT count(*) FROM sync.changes WHERE household_id=h) =
    (SELECT cursor FROM app.households WHERE id=h);
  PERFORM set_config('timed.actor',a::text,true);
END $test$;

CREATE ROLE timed_fixture NOLOGIN;
GRANT USAGE ON SCHEMA app,catalog,sync TO timed_fixture;
GRANT SELECT ON ALL TABLES IN SCHEMA app TO timed_fixture;
GRANT UPDATE ON app.batches,app.households TO timed_fixture;
GRANT INSERT ON sync.changes TO timed_fixture;
SET LOCAL ROLE timed_fixture;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM app.households)=1;
  UPDATE app.batches SET display_name='edited' WHERE deleted_at IS NULL;
  ASSERT FOUND;
END $$;
RESET ROLE;
UPDATE app.members SET role='reader';
SET LOCAL ROLE timed_fixture;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM app.batches)=2;
  UPDATE app.batches SET display_name='denied';
  ASSERT NOT FOUND;
END $$;
RESET ROLE;
UPDATE app.members SET revoked_at=now();
SET LOCAL ROLE timed_fixture;
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM app.batches); END $$;
RESET ROLE;
ROLLBACK;
