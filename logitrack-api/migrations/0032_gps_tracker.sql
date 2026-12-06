-- 0032_gps_tracker.sql: our in-truck GPS tracker (ADR 0033, ADR 0034; spec shared-docs/specs/gps-tracker-telemetry-upload.md),
-- the Firestore collections gps_devices, gps_device_keys (folded into gps_devices.key_hash) and gps_tracks. Never edit
-- this file once it is merged; follow-ups take the next number.
--
-- gps_devices: one row per tracker, keyed by the modem IMEI (unique across tenants: it is a physical device). key_hash is
-- sha256 of the device key, the only copy the platform keeps (the key is shown once); no read route returns it. The
-- device's latest fix (last_*) is the live marker of the dashboard map: the cartrack.sync prune keeps vehicle_locations
-- to Cartrack units, so our tracker's position lives on its own row, moved only forward in time.
-- gps_tracks: one row per uploaded batch (payload v1), append only. track_key = {imei}_{tFirstSec} is the idempotency key
-- (a retried upload hits ON CONFLICT DO NOTHING) and the id the device is acked with. truck_id is frozen at ingest: moving
-- the device to another truck later never rewrites history. points keeps the wire order
-- [tUnixSec, lat, lng, speedKmh, courseDeg, hdop|null, sats|null] so a day is returned without re-encoding.
--
-- Tenant rows (G-tenant): a device belongs to the tenant that registered it (own fleet for the legacy rows, ETL), its
-- tracks to the device's tenant at ingest.
-- Depends on: 0001 (triggers, RLS generator), 0002 (tenants, users), 0003 (trucks).
-- +goose Up
CREATE TABLE gps_devices (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  legacy_doc_id       text,                                -- gps_devices/{imei}
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  tenant_source       text NOT NULL DEFAULT 'form' CHECK (tenant_source IN ('task','trip','driver','truck','self','form','quarantine')),
  imei                text NOT NULL CHECK (imei ~ '^[0-9]{15}$'),
  label               text NOT NULL DEFAULT '' CHECK (char_length(label) <= 60),
  truck_id            uuid REFERENCES trucks(id),
  truck_license_plate text,                                -- denormalized at bind time (the plate tracks are stamped with)
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  key_hash            bytea CHECK (octet_length(key_hash) = 32),   -- sha256(key); NULL = no key yet (refused at ingest)
  key_rotated_at      timestamptz,
  created_by          uuid REFERENCES users(id),
  created_by_name     text,
  last_seen_at        timestamptz,                         -- every authenticated upload, heartbeats included
  fw_version          text,
  last_status         jsonb,                               -- the device status of payload v1 (battery, signal, backlog)
  last_point_at       timestamptz,                         -- newest fix received; the live marker below moves only forward
  last_lat            double precision,
  last_lng            double precision,
  last_speed_kmh      numeric(6,1),
  last_heading        numeric(5,1),
  last_moving         boolean,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((last_lat IS NULL) = (last_point_at IS NULL) AND (last_lng IS NULL) = (last_point_at IS NULL))
);
CREATE UNIQUE INDEX gps_devices_imei ON gps_devices (imei);
CREATE UNIQUE INDEX gps_devices_legacy ON gps_devices (legacy_doc_id) WHERE legacy_doc_id IS NOT NULL;
CREATE INDEX gps_devices_tenant ON gps_devices (tenant_id, imei);
CREATE INDEX gps_devices_truck ON gps_devices (truck_id);
CREATE TRIGGER gps_devices_set_updated_at BEFORE UPDATE ON gps_devices
  FOR EACH ROW EXECUTE FUNCTION trg_set_updated_at();

CREATE TABLE gps_tracks (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  device_id           uuid NOT NULL REFERENCES gps_devices(id),
  track_key           text NOT NULL CHECK (track_key ~ '^[0-9]{15}_[0-9]+$'),   -- {imei}_{tFirstSec} = the Firestore doc id
  truck_id            uuid REFERENCES trucks(id),          -- frozen at ingest
  truck_license_plate text,
  bangkok_date        date NOT NULL,                       -- Bangkok day of the first point
  first_at            timestamptz NOT NULL,
  last_at             timestamptz NOT NULL,
  point_count         integer NOT NULL CHECK (point_count BETWEEN 1 AND 300),
  mode                text NOT NULL CHECK (mode IN ('moving','parked')),
  fw_version          text,
  received_at         timestamptz NOT NULL DEFAULT now(),
  points              jsonb NOT NULL CHECK (jsonb_typeof(points) = 'array'),
  CHECK (last_at >= first_at)
);
CREATE UNIQUE INDEX gps_tracks_key ON gps_tracks (track_key);
CREATE INDEX gps_tracks_truck ON gps_tracks (truck_id, first_at);
CREATE INDEX gps_tracks_device ON gps_tracks (device_id, first_at);
CREATE INDEX gps_tracks_tenant ON gps_tracks (tenant_id, first_at);

-- +goose StatementBegin
DO $$ BEGIN
  CALL app_rls_tenant_table('gps_devices');
  CALL app_rls_tenant_table('gps_tracks');
END $$;
-- +goose StatementEnd

-- Devices are disabled, never deleted (history keeps pointing at them); tracks are append only.
GRANT SELECT, INSERT, UPDATE ON gps_devices TO logitrack_app, logitrack_etl;
GRANT SELECT, INSERT ON gps_tracks TO logitrack_app, logitrack_etl;
GRANT SELECT ON gps_devices, gps_tracks TO logitrack_readonly;

-- +goose Down
DROP TABLE gps_tracks;
DROP TABLE gps_devices;
