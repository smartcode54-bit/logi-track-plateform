-- Vehicle locations (T53, Appendix A §A.2.3, Appendix B §B.2.8): the latest Cartrack position per truck. The reads run
-- under db.WithPrincipal (RLS: G-tenant for staff, p_dispatch_read for dispatchers); the cartrack.sync consumer writes
-- in its system transaction.

-- name: ListVehicleLocations :many
-- GET /v1/vehicle-locations (staff): every position the caller's RLS admits, or only those of the given trucks
-- (vehicle_locations holds one row per truck that holds its GPS id, PruneVehicleLocations, so the list is bounded by the
-- fleet; no page is needed). A dispatcher or a customer-scope principal reads scope_vehicle_locations instead
-- (internal/scope/repo/scope_locations.sql, Appendix C §C.3.7).
SELECT truck_id, tenant_id, gps_vehicle_id, license_plate, lat, lng, speed_kmh, heading, engine_on, position_description,
       driver_name_raw, last_gps_at, odometer_km, fuel_level, fuel_percentage, updated_at
  FROM vehicle_locations
 WHERE cardinality(sqlc.arg(truck_ids)::uuid[]) = 0 OR truck_id = ANY (sqlc.arg(truck_ids)::uuid[])
 ORDER BY license_plate NULLS LAST, truck_id;

-- name: GPSTrucks :many
-- The trucks the sync maps Cartrack vehicles to (trucks_gps: one truck per GPS id across tenants), outside the
-- quarantine tenant (the ETL rejects a position of a quarantined truck the same way, §A.3.4).
SELECT t.id, t.tenant_id, t.gps_vehicle_id::text AS gps_vehicle_id, t.license_plate, t.cartrack_bound_at
  FROM trucks t
  JOIN tenants te ON te.id = t.tenant_id
 WHERE t.gps_vehicle_id IS NOT NULL AND btrim(t.gps_vehicle_id) <> '' AND te.kind <> 'quarantine';

-- name: PruneVehicleLocations :execrows
-- The positions of trucks that no longer hold the GPS id they were written with (the id was cleared, moved to another
-- truck, or the truck moved into the quarantine tenant): removed in the sync transaction before the upserts, as the
-- legacy document keyed by GPSVehicleId followed its tracker (fn:cartrack.ts:166-185). Use an anti-join against
-- the same trimmed keys as the sync so PostgreSQL can hash them once instead of scanning an array per position.
DELETE FROM vehicle_locations v
 WHERE NOT EXISTS (
       SELECT 1 FROM unnest(sqlc.arg(keep)::text[]) AS kept(gps_key)
        WHERE kept.gps_key = v.truck_id::text || '/' || v.gps_vehicle_id
 );

-- name: UpsertVehicleLocation :batchone
-- Latest only: one row per truck, replaced by a fix at least as new as the stored one (a fix without a GPS time is
-- stamped with the sync time by the consumer, so it always wins over an older one). The row follows its truck's
-- tenant (tenant_source 'truck', tenancy.Resolve chain viaTruck). No returned row means the stored fix is newer.
INSERT INTO vehicle_locations AS v (truck_id, tenant_id, tenant_source, gps_vehicle_id, license_plate, lat, lng, speed_kmh,
       heading, engine_on, position_description, driver_name_raw, last_gps_at, odometer_km, fuel_level, fuel_percentage)
VALUES (sqlc.arg(truck_id), sqlc.arg(tenant_id), 'truck', sqlc.arg(gps_vehicle_id), sqlc.narg(license_plate),
        sqlc.arg(lat), sqlc.arg(lng), sqlc.narg(speed_kmh), sqlc.narg(heading), sqlc.narg(engine_on),
        sqlc.narg(position_description), sqlc.narg(driver_name_raw), sqlc.arg(last_gps_at), sqlc.narg(odometer_km),
        sqlc.narg(fuel_level), sqlc.narg(fuel_percentage))
ON CONFLICT (truck_id) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id, tenant_source = EXCLUDED.tenant_source, gps_vehicle_id = EXCLUDED.gps_vehicle_id,
       license_plate = EXCLUDED.license_plate, lat = EXCLUDED.lat, lng = EXCLUDED.lng, speed_kmh = EXCLUDED.speed_kmh,
       heading = EXCLUDED.heading, engine_on = EXCLUDED.engine_on, position_description = EXCLUDED.position_description,
       driver_name_raw = EXCLUDED.driver_name_raw, last_gps_at = EXCLUDED.last_gps_at, odometer_km = EXCLUDED.odometer_km,
       fuel_level = EXCLUDED.fuel_level, fuel_percentage = EXCLUDED.fuel_percentage
 WHERE v.last_gps_at IS NULL OR EXCLUDED.last_gps_at >= v.last_gps_at
RETURNING truck_id;

-- name: AppendCartrackFix :batchexec
-- These are genuine event times only. A repeat poll is idempotent.
INSERT INTO cartrack_fixes (gps_vehicle_id, recorded_at, tenant_id, truck_id, received_at,
                           lat_e7, lng_e7, speed_dkmh, heading_ddeg, ignition)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
ON CONFLICT (gps_vehicle_id, recorded_at) DO NOTHING;

-- name: AppendEventPage :one
-- All vectors are built together from a single page. -1 marks unknown optional
-- values. Resolve the tenant and binding in this statement, even on a replay.
WITH fixes AS (
  SELECT unnest(sqlc.arg(ids)::text[]) AS gps,
         unnest(sqlc.arg(times)::timestamptz[]) AS at_time,
         unnest(sqlc.arg(lats)::int[]) AS lat,
         unnest(sqlc.arg(lngs)::int[]) AS lng,
         unnest(sqlc.arg(speeds)::smallint[]) AS speed,
         unnest(sqlc.arg(headings)::smallint[]) AS heading,
         unnest(sqlc.arg(ignitions)::smallint[]) AS ignition
), mapped AS (
  SELECT f.*, t.tenant_id, t.id AS truck_id
    FROM fixes f JOIN trucks t ON t.gps_vehicle_id=f.gps
    JOIN tenants te ON te.id=t.tenant_id
   WHERE te.kind <> 'quarantine'
     AND (t.cartrack_bound_at IS NULL OR f.at_time>=t.cartrack_bound_at)
), inserted AS (
  INSERT INTO cartrack_fixes (gps_vehicle_id,recorded_at,tenant_id,truck_id,
                             lat_e7,lng_e7,speed_dkmh,heading_ddeg,ignition)
  SELECT gps,at_time,tenant_id,truck_id,lat,lng,nullif(speed,-1),nullif(heading,-1),nullif(ignition,-1)=1
    FROM mapped
   ORDER BY gps,at_time
  ON CONFLICT (gps_vehicle_id,recorded_at) DO NOTHING
  RETURNING 1
)
SELECT (SELECT count(*) FROM mapped)::integer AS matched, count(*)::integer AS added FROM inserted;

-- name: LastEventProgress :one
-- A snapshot on its own cannot prove the preceding interval is complete.
SELECT (result->'events'->>'through')::timestamptz AS through,
       (result->'events'->>'repairBefore')::timestamptz AS repair_before
  FROM jobs
 WHERE type='cartrack.sync' AND status='succeeded'
   AND result->'events'->>'through' IS NOT NULL
 ORDER BY created_at DESC LIMIT 1;
