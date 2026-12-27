-- 0038_gps_fixes.sql: one row per fix of our GPS tracker (ADR 0036; spec shared-docs/specs/mv-go/gps-fixes-columnstore.md),
-- replacing the JSON batch rows of gps_tracks (0032, 0034). Never edit this file once it is merged.
--
-- gps_fixes is keyed (device_id, recorded_at): a retried upload, overlapping batches and a repeated point in one request
-- all collapse with ON CONFLICT DO NOTHING. Coordinates are integers of 1e-7 degree, speed and course of 0.1, HDOP of 0.1
-- (NULL = the receiver did not report it, -1 on the wire); truck_id and tenant_id are frozen at ingest as before.
--
-- No RLS: TimescaleDB refuses the columnstore on a table with row security. Nothing but the migrator reads the table
-- directly. logitrack_app may only INSERT (the ingest, in its system transaction); reads go through gps_truck_fixes(), a
-- SECURITY DEFINER function owned by logitrack_rls_definer that applies the G-tenant policies of app_rls_tenant_table
-- (p_bypass, p_tenant_staff, p_not_quarantine) as one predicate. Change both together.
--
-- With TimescaleDB (Community license): a hypertable of daily chunks in the private schema gps_chunks, columnstore
-- segmented by (tenant_id, device_id, truck_id) and ordered by recorded_at, compressed by a policy after 3 days (the
-- tracker's queue holds ~72 h; later points still land in compressed chunks). Without it (plain PostgreSQL, CI) the same
-- table and function, uncompressed.
--
-- Down rebuilds gps_tracks (0034 shape) from the fixes in 5-minute batches per device and truck; mode, fw_version and the
-- per-batch plate are not kept by gps_fixes, so they come back as 'moving' and NULL.
-- Depends on: 0001 (GUC helpers, bkk_date, app_drop_definer_function, RLS generator), 0002 (tenants), 0003 (trucks),
-- 0032/0034 (gps_devices, gps_tracks, gps_chunks).
-- +goose Up
-- Writers stop first (an old ingest waits here, then fails on the dropped table and the device retries), then the
-- tables the new foreign keys reference.
LOCK TABLE gps_tracks IN EXCLUSIVE MODE;
LOCK TABLE tenants, trucks, gps_devices IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE gps_fixes (
  device_id    uuid NOT NULL REFERENCES gps_devices(id),
  recorded_at  timestamptz NOT NULL,                      -- the point's t (whole seconds, UTC)
  tenant_id    uuid NOT NULL REFERENCES tenants(id),      -- the device's tenant at ingest
  truck_id     uuid REFERENCES trucks(id),                -- frozen at ingest
  received_at  timestamptz NOT NULL DEFAULT now(),
  lat_e7       integer  NOT NULL CHECK (lat_e7 BETWEEN -900000000 AND 900000000),
  lng_e7       integer  NOT NULL CHECK (lng_e7 BETWEEN -1800000000 AND 1800000000),
  speed_dkmh   smallint NOT NULL CHECK (speed_dkmh BETWEEN 0 AND 4000),
  heading_ddeg smallint NOT NULL CHECK (heading_ddeg BETWEEN 0 AND 3600),
  hdop_x10     smallint CHECK (hdop_x10 BETWEEN 0 AND 9999),
  sats         smallint CHECK (sats BETWEEN 0 AND 255),
  PRIMARY KEY (device_id, recorded_at)
);
CREATE INDEX gps_fixes_truck ON gps_fixes (truck_id, recorded_at);

-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    CREATE SCHEMA IF NOT EXISTS gps_chunks;
    REVOKE ALL ON SCHEMA gps_chunks FROM PUBLIC;
    PERFORM public.create_hypertable('public.gps_fixes', 'recorded_at', associated_schema_name => 'gps_chunks',
      chunk_time_interval => interval '1 day', create_default_indexes => false);
    IF current_setting('timescaledb.license', true) = 'timescale' THEN
      ALTER TABLE gps_fixes SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'tenant_id,device_id,truck_id',
                                 timescaledb.orderby = 'recorded_at');
      CALL public.add_columnstore_policy('public.gps_fixes', after => interval '3 days');
    ELSE
      RAISE NOTICE 'gps_fixes: TimescaleDB license % has no columnstore; the hypertable stays uncompressed',
        current_setting('timescaledb.license', true);
    END IF;
  END IF;
END $$;
-- +goose StatementEnd

-- Every point of every batch; the first batch (in time order) wins a repeated (device, t).
SELECT set_config('app.bypass_tenant', 'on', true);
INSERT INTO gps_fixes (device_id, recorded_at, tenant_id, truck_id, received_at, lat_e7, lng_e7, speed_dkmh, heading_ddeg,
                       hdop_x10, sats)
SELECT t.device_id, to_timestamp((p->>0)::bigint), t.tenant_id, t.truck_id, t.received_at,
       round((p->>1)::numeric * 10000000)::integer, round((p->>2)::numeric * 10000000)::integer,
       round((p->>3)::numeric * 10)::smallint, round((p->>4)::numeric * 10)::smallint,
       -- -1 (or any negative) is "not reported", as the ingest reads it.
       CASE WHEN (p->>5)::numeric >= 0 THEN least(round((p->>5)::numeric * 10), 9999)::smallint END,
       CASE WHEN (p->>6)::numeric >= 0 THEN least(round((p->>6)::numeric), 255)::smallint END
  FROM gps_tracks t CROSS JOIN LATERAL json_array_elements(t.points) p
 ORDER BY t.first_at, t.id
ON CONFLICT DO NOTHING;
-- +goose StatementBegin
DO $$
DECLARE
  want bigint;
  got  bigint;
BEGIN
  SELECT count(*) INTO want FROM (SELECT DISTINCT t.device_id, (p->>0)::bigint
                                    FROM gps_tracks t CROSS JOIN LATERAL json_array_elements(t.points) p) x;
  SELECT count(*) INTO got FROM gps_fixes;
  IF want <> got THEN
    RAISE EXCEPTION 'gps_fixes: % distinct points in gps_tracks, % copied', want, got;
  END IF;
END $$;
-- +goose StatementEnd
SELECT set_config('app.bypass_tenant', '', true);
DROP TABLE gps_tracks;

-- The read path of GET /v1/gps/tracks: the fixes of one truck in [p_from, p_to) that the caller's tenant policies let it
-- see, in time order.
-- +goose StatementBegin
CREATE FUNCTION gps_truck_fixes(p_truck uuid, p_from timestamptz, p_to timestamptz)
  RETURNS TABLE (recorded_at timestamptz, lat_e7 integer, lng_e7 integer, speed_dkmh smallint, heading_ddeg smallint,
                 hdop_x10 smallint, sats smallint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT f.recorded_at, f.lat_e7, f.lng_e7, f.speed_dkmh, f.heading_ddeg, f.hdop_x10, f.sats
    FROM gps_fixes f
   WHERE f.truck_id = p_truck AND f.recorded_at >= p_from AND f.recorded_at < p_to
     AND (app_bypass() OR (app_is_staff() AND app_tenant_in_reach(f.tenant_id)))
     AND (app_bypass() OR f.tenant_id IS DISTINCT FROM app_quarantine_tenant_id())
   ORDER BY f.recorded_at, f.device_id
$$;
-- +goose StatementEnd

-- Append only: the ingest inserts, the ETL loads and reconciles (its WithETL transaction already bypasses tenancy),
-- the definer reads. logitrack_readonly reads through the function, which shows rows only under the bypass GUC.
GRANT INSERT ON gps_fixes TO logitrack_app;
GRANT SELECT, INSERT ON gps_fixes TO logitrack_etl;
GRANT SELECT ON gps_fixes TO logitrack_rls_definer;
-- The hand-over of 0009: ACL first, then ownership (the migrator holds logitrack_rls_definer WITH INHERIT FALSE and
-- cannot change the ACL of a function it no longer owns).
GRANT CREATE ON SCHEMA public TO logitrack_rls_definer;
REVOKE ALL ON FUNCTION gps_truck_fixes(uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gps_truck_fixes(uuid, timestamptz, timestamptz) TO logitrack_app, logitrack_readonly;
ALTER FUNCTION gps_truck_fixes(uuid, timestamptz, timestamptz) OWNER TO logitrack_rls_definer;
REVOKE CREATE ON SCHEMA public FROM logitrack_rls_definer;

-- +goose Down
LOCK TABLE gps_fixes IN EXCLUSIVE MODE;
LOCK TABLE tenants, trucks, gps_devices IN SHARE ROW EXCLUSIVE MODE;
-- The function belongs to logitrack_rls_definer: dropped as its owner (0001).
CALL app_drop_definer_function('gps_truck_fixes(uuid,timestamptz,timestamptz)');

-- gps_tracks as 0032 + 0034 left it.
CREATE TABLE gps_tracks (
  id                  uuid NOT NULL DEFAULT uuidv7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  device_id           uuid NOT NULL REFERENCES gps_devices(id),
  track_key           text NOT NULL CHECK (track_key ~ '^[0-9]{15}_[0-9]+$'),
  truck_id            uuid REFERENCES trucks(id),
  truck_license_plate text,
  bangkok_date        date NOT NULL,
  first_at            timestamptz NOT NULL,
  last_at             timestamptz NOT NULL,
  point_count         integer NOT NULL CHECK (point_count BETWEEN 1 AND 300),
  mode                text NOT NULL CHECK (mode IN ('moving','parked')),
  fw_version          text,
  received_at         timestamptz NOT NULL DEFAULT now(),
  points              json NOT NULL,
  CHECK (last_at >= first_at),
  CONSTRAINT gps_tracks_points_check CHECK (json_typeof(points) = 'array'),
  CONSTRAINT gps_tracks_key_time CHECK (extract(epoch FROM first_at) = split_part(track_key, '_', 2)::numeric)
);
CREATE INDEX gps_tracks_truck ON gps_tracks (truck_id, first_at);
CREATE INDEX gps_tracks_device ON gps_tracks (device_id, first_at);
CREATE INDEX gps_tracks_tenant ON gps_tracks (tenant_id, first_at);
-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    ALTER TABLE gps_tracks ADD PRIMARY KEY (id, first_at);
    CREATE UNIQUE INDEX gps_tracks_key ON gps_tracks (track_key, first_at);
    PERFORM public.create_hypertable('public.gps_tracks', 'first_at', associated_schema_name => 'gps_chunks',
      chunk_time_interval => interval '1 day', create_default_indexes => false);
  ELSE
    ALTER TABLE gps_tracks ADD PRIMARY KEY (id);
    CREATE UNIQUE INDEX gps_tracks_key ON gps_tracks (track_key);
  END IF;
  CALL app_rls_tenant_table('gps_tracks');
END $$;
-- +goose StatementEnd

-- At most 300 distinct whole seconds fall in a 5-minute bin, the batch limit.
SELECT set_config('app.bypass_tenant', 'on', true);
INSERT INTO gps_tracks (tenant_id, device_id, track_key, truck_id, bangkok_date, first_at, last_at, point_count, mode,
                        received_at, points)
SELECT f.tenant_id, f.device_id, d.imei || '_' || extract(epoch FROM min(f.recorded_at))::bigint, f.truck_id,
       bkk_date(min(f.recorded_at)), min(f.recorded_at), max(f.recorded_at), count(*), 'moving', max(f.received_at),
       json_agg(json_build_array(extract(epoch FROM f.recorded_at)::bigint, (f.lat_e7 / 1e7)::float8,
                                 (f.lng_e7 / 1e7)::float8, (f.speed_dkmh / 10.0)::float8, (f.heading_ddeg / 10.0)::float8,
                                 (f.hdop_x10 / 10.0)::float8, f.sats) ORDER BY f.recorded_at)
  FROM gps_fixes f JOIN gps_devices d ON d.id = f.device_id
 GROUP BY f.tenant_id, f.device_id, f.truck_id, d.imei, date_bin(interval '5 minutes', f.recorded_at, timestamptz 'epoch');
SELECT set_config('app.bypass_tenant', '', true);
DROP TABLE gps_fixes;

GRANT SELECT, INSERT ON gps_tracks TO logitrack_app, logitrack_etl;
GRANT SELECT ON gps_tracks TO logitrack_readonly;
