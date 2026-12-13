-- The batch key already contains the partition time. Enforce this before making it
-- part of the unique index so the same acknowledgement cannot span two chunks.
-- +goose Up
-- Lock referenced tables before the batch table, in the order used by writers.
-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    LOCK TABLE tenants, trucks, gps_devices IN SHARE ROW EXCLUSIVE MODE;
  END IF;
END $$;
-- +goose StatementEnd

-- The entire array is served in wire order, never searched by field. JSON
-- keeps the compact text and avoids decoding numeric JSONB values on reads.
ALTER TABLE gps_tracks
  DROP CONSTRAINT gps_tracks_points_check,
  ALTER COLUMN points TYPE json USING points::json,
  ADD CONSTRAINT gps_tracks_points_check CHECK (json_typeof(points) = 'array'),
  ADD CONSTRAINT gps_tracks_key_time
  CHECK (extract(epoch FROM first_at) = split_part(track_key, '_', 2)::numeric);

-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    -- Direct access to a Timescale chunk would not apply the parent policies.
    -- The migrator owns this schema. App/ETL/readonly use only the parent.
    CREATE SCHEMA gps_chunks;
    REVOKE ALL ON SCHEMA gps_chunks FROM PUBLIC;
    PERFORM set_config('timescaledb.max_open_chunks_per_insert', '8', true);
    -- The owner needs COPY for migrate_data. Only the owner is exempt inside
    -- this transaction, under the exclusive DDL lock. Keep all policies.
    ALTER TABLE gps_tracks NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE gps_tracks DROP CONSTRAINT gps_tracks_pkey, ADD PRIMARY KEY (id, first_at);
    DROP INDEX gps_tracks_key;
    CREATE UNIQUE INDEX gps_tracks_key ON gps_tracks (track_key, first_at);
    PERFORM public.create_hypertable('public.gps_tracks', 'first_at',
      associated_schema_name => 'gps_chunks', chunk_time_interval => interval '1 day',
      create_default_indexes => false, migrate_data => true);
    ALTER TABLE gps_tracks FORCE ROW LEVEL SECURITY;
  END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM timescaledb_information.hypertables
               WHERE hypertable_schema = 'public' AND hypertable_name = 'gps_tracks') THEN
    -- Forced RLS on the referenced tables also applies during FK validation.
    PERFORM set_config('app.bypass_tenant', 'on', true);
    LOCK TABLE tenants, trucks, gps_devices IN SHARE ROW EXCLUSIVE MODE;
    LOCK TABLE gps_tracks IN ACCESS EXCLUSIVE MODE;
    CREATE TABLE gps_tracks_heap (LIKE gps_tracks INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    INSERT INTO gps_tracks_heap SELECT * FROM gps_tracks;
    DROP TABLE gps_tracks;
    DROP SCHEMA gps_chunks;
    ALTER TABLE gps_tracks_heap RENAME TO gps_tracks;
    ALTER TABLE gps_tracks ADD PRIMARY KEY (id),
      ADD FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      ADD FOREIGN KEY (device_id) REFERENCES gps_devices(id),
      ADD FOREIGN KEY (truck_id) REFERENCES trucks(id);
    CREATE UNIQUE INDEX gps_tracks_key ON gps_tracks (track_key);
    CREATE INDEX gps_tracks_truck ON gps_tracks (truck_id, first_at);
    CREATE INDEX gps_tracks_device ON gps_tracks (device_id, first_at);
    CREATE INDEX gps_tracks_tenant ON gps_tracks (tenant_id, first_at);
    CALL app_rls_tenant_table('gps_tracks');
    GRANT SELECT, INSERT ON gps_tracks TO logitrack_app, logitrack_etl;
    GRANT SELECT ON gps_tracks TO logitrack_readonly;
  END IF;
END $$;
-- +goose StatementEnd
ALTER TABLE gps_tracks
  DROP CONSTRAINT gps_tracks_key_time,
  DROP CONSTRAINT gps_tracks_points_check,
  ALTER COLUMN points TYPE jsonb USING points::jsonb,
  ADD CONSTRAINT gps_tracks_points_check CHECK (jsonb_typeof(points) = 'array');
