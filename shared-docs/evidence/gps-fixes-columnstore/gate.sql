-- The tenant gate of spec mv-go/gps-fixes-columnstore without RLS, with the mv-go role shapes (00-roles.sql): the owner is
-- a non-superuser migrator, the definer is BYPASSRLS, the app gets INSERT only. Each \echo states what must happen; the
-- statements that must fail run with ON_ERROR_STOP off.
\set ON_ERROR_STOP off
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE ROLE lab_migrator LOGIN NOSUPERUSER; CREATE ROLE lab_definer NOLOGIN BYPASSRLS;
CREATE ROLE lab_app LOGIN; CREATE ROLE lab_readonly LOGIN;
GRANT lab_definer TO lab_migrator WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON DATABASE gate TO lab_migrator; GRANT ALL ON SCHEMA public TO lab_migrator;
GRANT USAGE ON SCHEMA public TO lab_app, lab_readonly;
SET ROLE lab_migrator;
-- The GUC readers of 0001_preamble (subset).
CREATE FUNCTION app_bypass() RETURNS boolean LANGUAGE sql STABLE RETURN coalesce(current_setting('app.bypass_tenant', true), '') = 'on';
CREATE FUNCTION app_role() RETURNS text LANGUAGE sql STABLE RETURN coalesce(current_setting('app.role', true), '');
CREATE FUNCTION app_is_staff() RETURNS boolean LANGUAGE sql STABLE RETURN app_role() IN ('tenant_admin','manager','operation_staff','operator','user');
CREATE FUNCTION app_tenant_id() RETURNS uuid LANGUAGE sql STABLE RETURN nullif(current_setting('app.tenant_id', true), '')::uuid;
CREATE FUNCTION app_tenant_in_reach(t uuid) RETURNS boolean LANGUAGE sql STABLE RETURN t = app_tenant_id();
CREATE FUNCTION app_quarantine_tenant_id() RETURNS uuid LANGUAGE sql IMMUTABLE RETURN '00000000-0000-7000-8000-00000000000f'::uuid;
CREATE TABLE devices (id uuid PRIMARY KEY);
INSERT INTO devices SELECT md5('d' || d)::uuid FROM generate_series(1, 4) d;
CREATE SCHEMA gps_chunks; REVOKE ALL ON SCHEMA gps_chunks FROM PUBLIC;
CREATE TABLE gps_fixes (device_id uuid NOT NULL REFERENCES devices(id), recorded_at timestamptz NOT NULL, tenant_id uuid NOT NULL,
  truck_id uuid, lat_e7 int NOT NULL, lng_e7 int NOT NULL, speed_dkmh smallint, heading_ddeg smallint, hdop_x10 smallint, sats smallint,
  PRIMARY KEY (device_id, recorded_at));
CREATE INDEX gps_fixes_truck ON gps_fixes (truck_id, recorded_at);
SELECT create_hypertable('public.gps_fixes', 'recorded_at', associated_schema_name => 'gps_chunks',
  chunk_time_interval => interval '1 day', create_default_indexes => false);
\echo == the owner (not a superuser) enables the columnstore and its 3-day policy
ALTER TABLE gps_fixes SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'tenant_id,device_id,truck_id', timescaledb.orderby = 'recorded_at');
CALL add_columnstore_policy('gps_fixes', after => interval '3 days');
GRANT INSERT ON gps_fixes TO lab_app;
GRANT SELECT ON gps_fixes TO lab_definer;
-- The G-tenant policies of app_rls_tenant_table (p_bypass, p_tenant_staff, p_not_quarantine) as one predicate.
CREATE FUNCTION gps_truck_fixes(p_truck uuid, p_from timestamptz, p_to timestamptz)
 RETURNS TABLE (recorded_at timestamptz, lat_e7 int, lng_e7 int, speed_dkmh smallint, heading_ddeg smallint, hdop_x10 smallint, sats smallint)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT f.recorded_at, f.lat_e7, f.lng_e7, f.speed_dkmh, f.heading_ddeg, f.hdop_x10, f.sats FROM gps_fixes f
   WHERE f.truck_id = p_truck AND f.recorded_at >= p_from AND f.recorded_at < p_to
     AND (app_bypass() OR (app_is_staff() AND app_tenant_in_reach(f.tenant_id)))
     AND (app_bypass() OR f.tenant_id IS DISTINCT FROM app_quarantine_tenant_id())
   ORDER BY f.recorded_at, f.device_id $$;
REVOKE ALL ON FUNCTION gps_truck_fixes(uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gps_truck_fixes(uuid, timestamptz, timestamptz) TO lab_app;
RESET ROLE;
GRANT CREATE ON SCHEMA public TO lab_definer;
SET ROLE lab_migrator;
ALTER FUNCTION gps_truck_fixes(uuid, timestamptz, timestamptz) OWNER TO lab_definer;
RESET ROLE;
REVOKE CREATE ON SCHEMA public FROM lab_definer;
SET ROLE lab_app;
\echo == app: INSERT ... ON CONFLICT DO NOTHING without SELECT (2 x 4000)
INSERT INTO gps_fixes SELECT md5('d' || d)::uuid, date_trunc('day', now()) - interval '5 days' + s * interval '2 s', md5('t' || (d % 2))::uuid,
  md5('k' || d)::uuid, 137500000 + s, 1005000000 + s, 500, 1200, 12, 9 FROM generate_series(1, 4) d, generate_series(0, 999) s ON CONFLICT DO NOTHING;
INSERT INTO gps_fixes SELECT md5('d' || d)::uuid, date_trunc('day', now()) + s * interval '2 s', md5('t' || (d % 2))::uuid,
  md5('k' || d)::uuid, 137500000 + s, 1005000000 + s, 500, 1200, 12, 9 FROM generate_series(1, 4) d, generate_series(0, 999) s ON CONFLICT DO NOTHING;
RESET ROLE;
\echo == the policy job, run as the owner: the 5-day-old chunk is compressed, the current one is not
SET ROLE lab_migrator;
SELECT job_id FROM timescaledb_information.jobs WHERE hypertable_name = 'gps_fixes' \gset
CALL run_job(:job_id);
RESET ROLE;
SELECT chunk_schema, chunk_name, is_compressed FROM timescaledb_information.chunks WHERE hypertable_name = 'gps_fixes' ORDER BY range_start;
SET ROLE lab_app;
\echo == app: late duplicate (0), late new point (1), unknown device (FK error), in-batch duplicate (1) into the compressed chunk
INSERT INTO gps_fixes VALUES (md5('d2')::uuid, date_trunc('day', now()) - interval '5 days', md5('t0')::uuid, md5('k2')::uuid, 1, 1, 0, 0, 0, 0) ON CONFLICT DO NOTHING;
INSERT INTO gps_fixes VALUES (md5('d2')::uuid, date_trunc('day', now()) - interval '5 days' + interval '1 s', md5('t0')::uuid, md5('k2')::uuid, 1, 1, 0, 0, 0, 0) ON CONFLICT DO NOTHING;
INSERT INTO gps_fixes VALUES (md5('zz')::uuid, date_trunc('day', now()) - interval '5 days', md5('t0')::uuid, md5('k2')::uuid, 1, 1, 0, 0, 0, 0) ON CONFLICT DO NOTHING;
INSERT INTO gps_fixes SELECT * FROM unnest(ARRAY[md5('d2'), md5('d2')]::uuid[], ARRAY[date_trunc('day', now()) - interval '5 days' + interval '3 s', date_trunc('day', now()) - interval '5 days' + interval '3 s'],
  ARRAY[md5('t0'), md5('t0')]::uuid[], ARRAY[md5('k2'), md5('k2')]::uuid[], ARRAY[1, 2], ARRAY[1, 2], ARRAY[0, 0]::smallint[], ARRAY[0, 0]::smallint[], ARRAY[0, 0]::smallint[], ARRAY[0, 0]::smallint[]) ON CONFLICT DO NOTHING;
\echo == app: no direct read, update or delete (4 permission errors)
SELECT count(*) FROM gps_fixes;
SELECT count(*) FROM gps_chunks._hyper_1_1_chunk;
UPDATE gps_fixes SET lat_e7 = 0;
DELETE FROM gps_fixes;
\echo == app through the function: staff of tenant t0 sees truck k2 (2002), not truck k1 of t1 (0)
SELECT set_config('app.role', 'operator', false), set_config('app.tenant_id', md5('t0')::uuid::text, false);
SELECT count(*) FROM gps_truck_fixes(md5('k2')::uuid, '-infinity', 'infinity');
SELECT count(*) FROM gps_truck_fixes(md5('k1')::uuid, '-infinity', 'infinity');
\echo == a driver principal sees nothing (0); the bypass sees truck k1 (2000)
SELECT set_config('app.role', 'driver', false);
SELECT count(*) FROM gps_truck_fixes(md5('k2')::uuid, '-infinity', 'infinity');
SELECT set_config('app.bypass_tenant', 'on', false);
SELECT count(*) FROM gps_truck_fixes(md5('k1')::uuid, '-infinity', 'infinity');
RESET ROLE;
\echo == readonly: neither the table nor the function (2 permission errors)
SET ROLE lab_readonly;
SELECT count(*) FROM gps_fixes;
SELECT count(*) FROM gps_truck_fixes(md5('k1')::uuid, '-infinity', 'infinity');
RESET ROLE;
