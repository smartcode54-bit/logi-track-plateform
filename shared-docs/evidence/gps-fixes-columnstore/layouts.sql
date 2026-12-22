-- Four layouts of the same synthetic day: 100 trackers, 8 h moving (15 pts / 30 s), 16 h parked (5 pts / 300 s).
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS timescaledb;
SET TIME ZONE 'UTC'; SET work_mem='64MB';
CREATE TEMP TABLE fleet AS SELECT n, md5('truck'||n)::uuid truck, md5('device'||n)::uuid device, md5('tenant'||(n%10))::uuid tenant FROM generate_series(1,100) n;
-- 100 units, 8 h moving (15 pts/30 s, 2 s step), 16 h parked (5 pts/300 s, 60 s step): 15,360 pts/unit/day
CREATE TEMP TABLE slots AS
 SELECT ts, extract(epoch FROM ts)::bigint t, CASE WHEN moving THEN 15 ELSE 5 END cnt, CASE WHEN moving THEN 2 ELSE 60 END step_s, moving
 FROM (SELECT '2026-01-01 00:00Z'::timestamptz + i*interval '30 seconds' ts, true moving FROM generate_series(0,959) i
       UNION ALL SELECT '2026-01-01 08:00Z'::timestamptz + i*interval '300 seconds', false FROM generate_series(0,191) i) q;
-- realistic-ish wobble: lat/lng drift + noise, speed varies, hdop/sats vary
CREATE TEMP TABLE pts AS
 SELECT f.device, f.truck, f.tenant, s.t + j*s.step_s AS t, s.moving, s.t AS batch_t, s.cnt,
   round((13.7 + n*0.001 + (s.t+j*s.step_s - 1767225600)*CASE WHEN s.moving THEN 0.000003 ELSE 0 END + (random()-0.5)*0.00004)::numeric, 6) lat,
   round((100.5 + n*0.001 + (s.t+j*s.step_s - 1767225600)*CASE WHEN s.moving THEN 0.000002 ELSE 0 END + (random()-0.5)*0.00004)::numeric, 6) lng,
   CASE WHEN s.moving THEN round((40+random()*30)::numeric,1) ELSE round((random()*1.5)::numeric,1) END spd,
   round((random()*359.9)::numeric,1) crs, round((0.7+random()*1.5)::numeric,1) hdop, 7+floor(random()*8)::int sats
 FROM slots s CROSS JOIN fleet f CROSS JOIN LATERAL generate_series(0, s.cnt-1) j;
SELECT count(*) points FROM pts;

-- A) current 0034 layout: batch JSON, rowstore, RLS-compatible
CREATE TABLE a_batches (id uuid NOT NULL DEFAULT uuidv7(), tenant_id uuid NOT NULL, device_id uuid NOT NULL, track_key text NOT NULL,
  truck_id uuid, truck_license_plate text, bangkok_date date NOT NULL, first_at timestamptz NOT NULL, last_at timestamptz NOT NULL,
  point_count int NOT NULL, mode text NOT NULL, fw_version text, received_at timestamptz NOT NULL DEFAULT now(), points json NOT NULL,
  PRIMARY KEY (id, first_at));
CREATE UNIQUE INDEX ON a_batches (track_key, first_at);
CREATE INDEX ON a_batches (truck_id, first_at); CREATE INDEX ON a_batches (device_id, first_at); CREATE INDEX ON a_batches (tenant_id, first_at);
SELECT create_hypertable('a_batches','first_at',chunk_time_interval=>interval '1 day',create_default_indexes=>false);
INSERT INTO a_batches (tenant_id, device_id, track_key, truck_id, truck_license_plate, bangkok_date, first_at, last_at, point_count, mode, fw_version, points)
 SELECT tenant, device, lpad(abs(hashtext(device::text))::text,15,'0')||'_'||batch_t, truck, 'LAB-1234', '2026-01-01', to_timestamp(min(t)), to_timestamp(max(t)), count(*),
   CASE WHEN bool_or(moving) THEN 'moving' ELSE 'parked' END, '0.5.1',
   ('['||string_agg(format('[%s,%s,%s,%s,%s,%s,%s]', t, lat, lng, spd, crs, hdop, sats), ',' ORDER BY t)||']')::json
 FROM pts GROUP BY tenant, device, truck, batch_t;

-- B) A + lz4 inline compression of the JSON (toast_tuple_target 128): still rowstore + RLS
CREATE TABLE b_batches (LIKE a_batches INCLUDING DEFAULTS);
ALTER TABLE b_batches ADD PRIMARY KEY (id, first_at);
CREATE UNIQUE INDEX ON b_batches (track_key, first_at);
CREATE INDEX ON b_batches (truck_id, first_at); CREATE INDEX ON b_batches (device_id, first_at); CREATE INDEX ON b_batches (tenant_id, first_at);
ALTER TABLE b_batches ALTER COLUMN points SET COMPRESSION lz4;
SELECT create_hypertable('b_batches','first_at',chunk_time_interval=>interval '1 day',create_default_indexes=>false);
ALTER TABLE b_batches SET (toast_tuple_target = 128);
-- chunk created on first insert inherits? set after insert test below
INSERT INTO b_batches SELECT * FROM a_batches;
SELECT c AS bchunk FROM show_chunks('b_batches') c \gset
SELECT reloptions FROM pg_class WHERE oid = :'bchunk'::regclass;

-- C) per-point rowstore (RLS-compatible)
CREATE TABLE c_fixes (device_id uuid NOT NULL, recorded_at timestamptz NOT NULL, tenant_id uuid NOT NULL, truck_id uuid,
  lat_e7 int NOT NULL, lng_e7 int NOT NULL, speed_dkmh smallint, heading_ddeg smallint, hdop_x10 smallint, sats smallint,
  PRIMARY KEY (device_id, recorded_at));
CREATE INDEX ON c_fixes (truck_id, recorded_at);
SELECT create_hypertable('c_fixes','recorded_at',chunk_time_interval=>interval '1 day',create_default_indexes=>false);
INSERT INTO c_fixes SELECT device, to_timestamp(t), tenant, truck, round(lat*1e7)::int, round(lng*1e7)::int, round(spd*10)::smallint, round(crs*10)::smallint, round(hdop*10)::smallint, sats FROM pts ORDER BY t;

-- D) per-point columnstore (no RLS possible)
CREATE TABLE d_fixes (LIKE c_fixes);
ALTER TABLE d_fixes ADD PRIMARY KEY (device_id, recorded_at);
CREATE INDEX ON d_fixes (truck_id, recorded_at);
SELECT create_hypertable('d_fixes','recorded_at',chunk_time_interval=>interval '1 day',create_default_indexes=>false);
ALTER TABLE d_fixes SET (timescaledb.enable_columnstore, timescaledb.segmentby='tenant_id,device_id,truck_id', timescaledb.orderby='recorded_at');
INSERT INTO d_fixes SELECT * FROM c_fixes;
SELECT count(*) FROM (SELECT compress_chunk(c) FROM show_chunks('d_fixes') c) x;

VACUUM ANALYZE a_batches; VACUUM ANALYZE b_batches; VACUUM ANALYZE c_fixes; VACUUM ANALYZE d_fixes;
SELECT l layout, d.total_bytes, d.index_bytes, round(d.total_bytes/1536000.0,1) b_per_pt, round(d.total_bytes/1536000.0*15360*1000*90/1073741824.0,2) gib_1000trucks_90d
FROM (VALUES ('A batch json (now)','a_batches'),('B batch json lz4','b_batches'),('C per-point rowstore','c_fixes'),('D per-point columnstore','d_fixes')) v(l,t)
CROSS JOIN LATERAL hypertable_detailed_size(t::regclass) d;
SELECT * FROM chunk_columnstore_stats('d_fixes');

\echo == read one truck one day
\timing on
SELECT count(*), sum(length(points::text)) FROM a_batches WHERE truck_id = md5('truck7')::uuid AND first_at >= '2025-12-31 23:50Z' AND first_at < '2026-01-02Z';
SELECT count(*), sum(length(points::text)) FROM b_batches WHERE truck_id = md5('truck7')::uuid AND first_at >= '2025-12-31 23:50Z' AND first_at < '2026-01-02Z';
SELECT count(*) FROM c_fixes WHERE truck_id = md5('truck7')::uuid AND recorded_at >= '2026-01-01Z' AND recorded_at < '2026-01-02Z';
SELECT count(*) FROM d_fixes WHERE truck_id = md5('truck7')::uuid AND recorded_at >= '2026-01-01Z' AND recorded_at < '2026-01-02Z';
EXPLAIN (ANALYZE, BUFFERS, COSTS off) SELECT recorded_at, lat_e7, lng_e7, speed_dkmh, heading_ddeg, hdop_x10, sats FROM d_fixes WHERE truck_id = md5('truck7')::uuid AND recorded_at >= '2026-01-01Z' AND recorded_at < '2026-01-02Z' ORDER BY recorded_at;
EXPLAIN (ANALYZE, BUFFERS, COSTS off) SELECT recorded_at, lat_e7, lng_e7, speed_dkmh, heading_ddeg, hdop_x10, sats FROM c_fixes WHERE truck_id = md5('truck7')::uuid AND recorded_at >= '2026-01-01Z' AND recorded_at < '2026-01-02Z' ORDER BY recorded_at;
\echo == late insert + dup into compressed chunk
INSERT INTO d_fixes SELECT * FROM c_fixes WHERE device_id = md5('device7')::uuid AND recorded_at < '2026-01-01 00:10Z' ON CONFLICT DO NOTHING;
INSERT INTO d_fixes VALUES (md5('device7')::uuid, '2026-01-01 00:00:01Z', md5('tenant7')::uuid, md5('truck7')::uuid, 1,1,0,0,0,0) ON CONFLICT DO NOTHING;
