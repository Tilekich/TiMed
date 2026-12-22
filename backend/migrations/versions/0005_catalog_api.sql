CREATE SCHEMA catalog_api;
REVOKE ALL ON SCHEMA catalog_api FROM PUBLIC;
REVOKE SELECT ON catalog.reviewed_gtins FROM timed_runtime;

-- Do not allow new name, ingredient or manufacturer evidence to be attached to a sealed snapshot.
CREATE TRIGGER staging_trade_name BEFORE INSERT ON catalog.trade_names
    FOR EACH ROW EXECUTE FUNCTION ingest.require_staging();
CREATE TRIGGER staging_composition BEFORE INSERT ON catalog.composition
    FOR EACH ROW EXECUTE FUNCTION ingest.require_staging();
CREATE TRIGGER staging_package_maker BEFORE INSERT ON catalog.package_makers
    FOR EACH ROW EXECUTE FUNCTION ingest.require_staging();

-- pg_c_utf8 supplies Unicode lowercase even in a cluster initialized under the C locale.
CREATE FUNCTION catalog_api.fold(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT pg_catalog.lower(normalize(value, NFKC) COLLATE pg_catalog.pg_c_utf8)
$$;
CREATE INDEX catalog_api_name_prefix ON catalog.trade_names
    USING spgist ((catalog_api.fold(label) COLLATE pg_catalog."C"));
CREATE INDEX catalog_api_substance_prefix ON catalog.substances
    USING spgist ((catalog_api.fold(label) COLLATE pg_catalog."C"));
CREATE INDEX catalog_api_name_product ON catalog.trade_names(product_id) WHERE NOT is_alias;
CREATE INDEX catalog_api_composition_substance ON catalog.composition(substance_id);
CREATE INDEX catalog_api_claim_package_market ON catalog.claims(package_id, market);

CREATE FUNCTION catalog_api.market_day(region text, instant timestamptz) RETURNS date
LANGUAGE sql STABLE STRICT PARALLEL SAFE AS $$
    SELECT (instant AT TIME ZONE CASE region
        WHEN 'KG' THEN 'Asia/Bishkek' WHEN 'RU' THEN 'Europe/Moscow' ELSE 'UTC'
    END)::date
$$;

-- Eligible evidence is not yet a reviewed listing. Even a status must not expose a
-- code whose only evidence is private, expired, retired or outside the requested market.
CREATE VIEW catalog_api.eligible_claims AS
SELECT c.id AS claim_id, c.gtin, c.market, c.record_id, c.package_id,
       p.product_id, i.id AS import_id
FROM catalog.claims c
JOIN catalog.package_sources ps ON (ps.package_id, ps.record_id) = (c.package_id, c.record_id)
JOIN catalog.packages p ON p.id = c.package_id
JOIN catalog.products d ON d.id = p.product_id
JOIN ingest.records r ON r.id = c.record_id
JOIN ingest.imports i ON i.id = r.import_id
JOIN ingest.sources s ON s.id = i.source_id
JOIN ingest.records pb ON pb.id = p.basis_record AND pb.import_id = i.id
JOIN ingest.records db ON db.id = d.basis_record AND db.import_id = i.id
WHERE i.state = 'published' AND s.distribution = 'permitted'
  AND i.fetched_at <= statement_timestamp() AND i.fresh_until > statement_timestamp()
  AND p.retired_at IS NULL AND ps.is_active IS TRUE
  AND EXISTS (
      SELECT FROM catalog.registrations reg JOIN ingest.records rr ON rr.id = reg.record_id
      WHERE reg.product_id = p.product_id AND (reg.package_id IS NULL OR reg.package_id = p.id)
        AND rr.import_id = i.id AND reg.country = c.market AND reg.is_active IS TRUE
        AND reg.valid_from <= catalog_api.market_day(c.market, statement_timestamp())
        AND reg.valid_to >= catalog_api.market_day(c.market, statement_timestamp())
  )
  AND EXISTS (
      SELECT FROM catalog.trade_names tn JOIN ingest.records nr ON nr.id = tn.record_id
      WHERE tn.product_id = p.product_id AND NOT tn.is_alias AND nr.import_id = i.id
  );

-- Approval must match the global evidence revision (the same invariant used by
-- catalog.reviewed_gtins). Additional private evidence can disable auto-fill.
CREATE VIEW catalog_api.approved_packages AS
SELECT e.*,
       (EXISTS (SELECT FROM catalog.claims other WHERE other.gtin = e.gtin AND other.id <> e.claim_id)
        OR EXISTS (SELECT FROM catalog.conflicts f WHERE f.gtin = e.gtin)) AS manual_only
FROM catalog_api.eligible_claims e
JOIN catalog.gtin_cases g ON g.gtin = e.gtin
JOIN catalog.reviews rv ON rv.gtin = e.gtin AND rv.market = e.market AND rv.revision = g.revision
    AND rv.selected_claim = e.claim_id AND rv.decision = 'approve';

CREATE FUNCTION catalog_api.product_name(item uuid, release uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT n.label FROM catalog.trade_names n JOIN ingest.records r ON r.id = n.record_id
    WHERE n.product_id = item AND r.import_id = release AND NOT n.is_alias
    ORDER BY n.id LIMIT 1
$$;

CREATE FUNCTION catalog_api.lookup(region text, code text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    WITH visible AS MATERIALIZED (
        SELECT claim_id, market FROM catalog_api.eligible_claims WHERE gtin = code
    ), choice AS (
        SELECT product_id, package_id FROM catalog_api.approved_packages
        WHERE market = region AND gtin = code AND NOT manual_only
    ), public_conflict AS (
        SELECT f.id FROM catalog.conflicts f
        JOIN catalog.conflict_claims m ON m.conflict_id = f.id AND m.gtin = f.gtin
        LEFT JOIN visible v ON v.claim_id = m.claim_id
        WHERE f.gtin = code AND f.category IN ('conflict', 'lexical_difference')
        GROUP BY f.id HAVING count(*) > 1 AND count(*) = count(v.claim_id)
    )
    SELECT CASE
        WHEN NOT EXISTS (SELECT FROM visible WHERE market = region)
            THEN jsonb_build_object('status', 'unknown')
        WHEN EXISTS (SELECT FROM choice)
            THEN (SELECT jsonb_build_object('status','found','product_id',product_id,'package_id',package_id)
                  FROM choice)
        ELSE jsonb_build_object('status', 'unresolved', 'reason', CASE
            WHEN EXISTS (SELECT FROM public_conflict) THEN 'conflict'
            WHEN (SELECT count(*) FROM visible) > 1 THEN 'ambiguous'
            ELSE 'review_required'
        END)
    END
$$;

CREATE FUNCTION catalog_api.search(region text, field_name text, needle text, page_after uuid, cap integer)
RETURNS TABLE (id uuid, name text, kind text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    WITH matches AS MATERIALIZED (
        SELECT tn.product_id, tn.record_id FROM catalog.trade_names tn
        WHERE field_name = 'name' AND char_length(needle) BETWEEN 2 AND 100
          AND catalog_api.fold(tn.label) COLLATE pg_catalog."C" ^@ catalog_api.fold(needle)
          AND (page_after IS NULL OR tn.product_id > page_after)
        UNION ALL
        SELECT co.product_id, co.record_id FROM catalog.substances su
        JOIN catalog.composition co ON co.substance_id = su.id
        WHERE field_name = 'substance' AND char_length(needle) BETWEEN 2 AND 100
          AND catalog_api.fold(su.label) COLLATE pg_catalog."C" ^@ catalog_api.fold(needle)
          AND (page_after IS NULL OR co.product_id > page_after)
    ), candidates AS (
        SELECT DISTINCT m.product_id, r.import_id
        FROM matches m JOIN ingest.records r ON r.id = m.record_id
        ORDER BY m.product_id, r.import_id
    ), page AS (
        SELECT candidate.product_id, candidate.import_id
        FROM candidates candidate
        CROSS JOIN LATERAL (
            SELECT FROM catalog_api.approved_packages a
            WHERE a.market = region AND a.product_id = candidate.product_id AND a.import_id = candidate.import_id
            LIMIT 1
        ) admitted
        ORDER BY candidate.product_id LIMIT least(greatest(cap, 1), 51)
    )
    SELECT p.id, catalog_api.product_name(p.id, page.import_id), p.kind
    FROM page JOIN catalog.products p ON p.id = page.product_id ORDER BY p.id
$$;

CREATE FUNCTION catalog_api.product_card(region text, item uuid, page_after uuid, cap integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    WITH proof AS MATERIALIZED (
        SELECT DISTINCT a.import_id FROM catalog_api.approved_packages a
        WHERE a.market = region AND a.product_id = item
    ), listings AS (
        SELECT a.package_id, p.presentation, bool_or(a.manual_only) AS manual_only
        FROM catalog_api.approved_packages a JOIN catalog.packages p ON p.id = a.package_id
        WHERE a.market = region AND a.product_id = item AND (page_after IS NULL OR a.package_id > page_after)
        GROUP BY a.package_id, p.presentation
        ORDER BY a.package_id LIMIT least(greatest(cap, 1), 51)
    )
    SELECT jsonb_build_object(
        'id', d.id, 'name', catalog_api.product_name(d.id, proof.import_id),
        'kind', d.kind, 'form', f.label,
        'substances', ARRAY(
            SELECT DISTINCT su.label FROM catalog.composition co
            JOIN catalog.substances su ON su.id = co.substance_id JOIN ingest.records r ON r.id = co.record_id
            WHERE co.product_id = d.id AND r.import_id = proof.import_id ORDER BY su.label LIMIT 100
        ),
        'packages', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'id', package_id, 'presentation', presentation, 'manual_only', manual_only
        ) ORDER BY package_id) FROM listings), '[]'::jsonb)
    )
    FROM proof JOIN catalog.products d ON d.id = item LEFT JOIN catalog.forms f ON f.id = d.form_id
$$;

CREATE FUNCTION catalog_api.package_card(region text, item uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'id', p.id, 'product_id', a.product_id, 'name', catalog_api.product_name(a.product_id, a.import_id),
        'presentation', p.presentation, 'size_value', p.size_value::text, 'size_unit', p.size_unit,
        'manual_only', a.manual_only,
        'dosage_text', CASE WHEN ps.dosage_method IN ('source', 'manual') THEN ps.dosage_text END,
        'manufacturers', ARRAY(
            SELECT DISTINCT m.label FROM catalog.package_makers pm
            JOIN catalog.manufacturers m ON m.id = pm.maker_id
            WHERE pm.package_id = p.id AND pm.record_id = a.record_id AND pm.role = 'manufacturer'
            ORDER BY m.label LIMIT 100
        )
    )
    FROM catalog_api.approved_packages a JOIN catalog.packages p ON p.id = a.package_id
    JOIN catalog.package_sources ps ON (ps.package_id, ps.record_id) = (a.package_id, a.record_id)
    WHERE a.market = region AND a.package_id = item
    ORDER BY a.manual_only DESC, a.gtin, a.claim_id LIMIT 1
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA catalog_api FROM PUBLIC;
-- Index maintenance also invokes the immutable search expression for a staged insert.
GRANT EXECUTE ON FUNCTION catalog_api.fold(text) TO timed_import;
GRANT USAGE ON SCHEMA catalog_api TO timed_catalog_read;
GRANT EXECUTE ON FUNCTION catalog_api.lookup(text,text),
    catalog_api.search(text,text,text,uuid,integer), catalog_api.product_card(text,uuid,uuid,integer),
    catalog_api.package_card(text,uuid) TO timed_catalog_read;
