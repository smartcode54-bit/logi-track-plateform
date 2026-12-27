-- Expect: ERROR "columnstore cannot be used on table with row security".
CREATE EXTENSION IF NOT EXISTS timescaledb;
SELECT extversion, current_setting('timescaledb.license') FROM pg_extension WHERE extname = 'timescaledb';
CREATE TABLE fixes (device_id uuid NOT NULL, recorded_at timestamptz NOT NULL, tenant_id uuid NOT NULL,
  PRIMARY KEY (device_id, recorded_at));
SELECT create_hypertable('fixes', 'recorded_at', chunk_time_interval => interval '1 day', create_default_indexes => false);
ALTER TABLE fixes ENABLE ROW LEVEL SECURITY;
ALTER TABLE fixes FORCE ROW LEVEL SECURITY;
CREATE POLICY p_tenant ON fixes USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
ALTER TABLE fixes SET (timescaledb.enable_columnstore, timescaledb.segmentby = 'tenant_id,device_id', timescaledb.orderby = 'recorded_at');
