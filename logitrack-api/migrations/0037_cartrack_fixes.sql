-- Cartrack has a single account per installation. Its vehicle IDs are opaque
-- strings, not the IMEIs used in gps_tracks. Keep the provider timestamp.
-- +goose Up
ALTER TABLE trucks ADD COLUMN cartrack_bound_at timestamptz;
SELECT set_config('app.bypass_tenant', 'on', true);
-- The existing trucks_gps unique index rejects trim collisions atomically.
UPDATE trucks SET gps_vehicle_id = nullif(btrim(gps_vehicle_id, E' \t\n\r\f'), '')
WHERE gps_vehicle_id IS DISTINCT FROM nullif(btrim(gps_vehicle_id, E' \t\n\r\f'), '');
SELECT set_config('app.bypass_tenant', '', true);

-- Existing mappings predate this guard. On subsequent moves, never attribute
-- a cached status from before the new binding to the next truck or tenant.
-- +goose StatementBegin
CREATE FUNCTION bind_cartrack_unit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.gps_vehicle_id := nullif(btrim(NEW.gps_vehicle_id, E' \t\n\r\f'), '');
  IF NEW.gps_vehicle_id IS NULL THEN
    NEW.cartrack_bound_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.gps_vehicle_id IS DISTINCT FROM NEW.gps_vehicle_id
        OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
    NEW.cartrack_bound_at := statement_timestamp();
  ELSE
    NEW.cartrack_bound_at := OLD.cartrack_bound_at;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER trucks_cartrack_binding BEFORE INSERT OR UPDATE OF gps_vehicle_id,tenant_id,cartrack_bound_at
ON trucks FOR EACH ROW EXECUTE FUNCTION bind_cartrack_unit();

CREATE TABLE cartrack_fixes (
  gps_vehicle_id text NOT NULL CHECK (gps_vehicle_id <> '' AND gps_vehicle_id = btrim(gps_vehicle_id)),
  recorded_at timestamptz NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  truck_id uuid NOT NULL REFERENCES trucks(id),
  received_at timestamptz NOT NULL DEFAULT now(),
  lat_e7 integer NOT NULL CHECK (lat_e7 BETWEEN -900000000 AND 900000000),
  lng_e7 integer NOT NULL CHECK (lng_e7 BETWEEN -1800000000 AND 1800000000),
  speed_dkmh smallint CHECK (speed_dkmh BETWEEN 0 AND 10000),
  heading_ddeg smallint CHECK (heading_ddeg BETWEEN 0 AND 3600),
  ignition boolean,
  PRIMARY KEY (gps_vehicle_id,recorded_at)
);
CREATE INDEX cartrack_fixes_route ON cartrack_fixes (truck_id,recorded_at DESC);
-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname='timescaledb') THEN
    CREATE SCHEMA IF NOT EXISTS gps_chunks;
    REVOKE ALL ON SCHEMA gps_chunks FROM PUBLIC;
    PERFORM public.create_hypertable('public.cartrack_fixes', 'recorded_at',
      associated_schema_name=>'gps_chunks', chunk_time_interval=>interval '1 day',
      create_default_indexes=>false);
  END IF;
  CALL app_rls_tenant_table('cartrack_fixes');
END $$;
-- +goose StatementEnd
GRANT SELECT, INSERT ON cartrack_fixes TO logitrack_app, logitrack_etl;
GRANT SELECT ON cartrack_fixes TO logitrack_readonly;

-- +goose Down
DROP TABLE cartrack_fixes;
DROP TRIGGER trucks_cartrack_binding ON trucks;
DROP FUNCTION bind_cartrack_unit();
ALTER TABLE trucks DROP COLUMN cartrack_bound_at;
