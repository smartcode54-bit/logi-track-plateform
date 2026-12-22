-- The GPS tracker of ADR 0033 / ADR 0034 (migration 0032; its points in gps_fixes since ADR 0036, migration 0038). The device routes run under db.WithPrincipal (RLS G-tenant
-- decides the tenant); the ingest, which has no principal, runs in one system transaction after the device key matched.
-- key_hash is read by the ingest only: no other query returns it.

-- name: ListDevices :many
SELECT d.id, d.tenant_id, d.imei, d.label, d.truck_id, d.truck_license_plate, d.status, (d.key_hash IS NOT NULL)::boolean AS has_key,
       d.key_rotated_at, d.created_by_name, d.created_at, d.last_seen_at, d.fw_version, d.last_status, d.last_point_at
  FROM gps_devices d
 ORDER BY d.imei;

-- name: GetDevice :one
SELECT d.id, d.tenant_id, d.imei, d.label, d.truck_id, d.truck_license_plate, d.status, (d.key_hash IS NOT NULL)::boolean AS has_key,
       d.key_rotated_at, d.created_by_name, d.created_at, d.last_seen_at, d.fw_version, d.last_status, d.last_point_at
  FROM gps_devices d
 WHERE d.id = sqlc.arg(id);

-- name: LockDevice :one
SELECT id, tenant_id, truck_id FROM gps_devices WHERE id = sqlc.arg(id) FOR UPDATE;

-- name: TruckOf :one
-- The truck a device is bound to, as the caller's RLS sees it (a truck of another tenant is not found).
SELECT id, tenant_id, license_plate FROM trucks WHERE id = sqlc.arg(id);

-- name: ActorName :one
SELECT coalesce(nullif(btrim(display_name), ''), email::text, '')::text AS name FROM users WHERE id = sqlc.arg(id);

-- name: InsertDevice :one
INSERT INTO gps_devices (tenant_id, imei, label, truck_id, truck_license_plate, key_hash, key_rotated_at, created_by, created_by_name)
VALUES (sqlc.arg(tenant_id), sqlc.arg(imei), sqlc.arg(label), sqlc.narg(truck_id), sqlc.narg(truck_license_plate),
        sqlc.arg(key_hash), now(), sqlc.narg(created_by), sqlc.narg(created_by_name))
RETURNING id;

-- name: UpdateDevice :exec
-- PATCH: label and status as given; a new truck (or none) also clears the live marker, which carries the old truck's
-- plate (the next upload sets it again). History keeps the truck it was recorded on.
UPDATE gps_devices
   SET label = sqlc.arg(label), status = sqlc.arg(status), truck_id = sqlc.narg(truck_id),
       truck_license_plate = sqlc.narg(truck_license_plate),
       last_point_at = CASE WHEN sqlc.arg(truck_changed)::boolean THEN NULL ELSE last_point_at END,
       last_lat = CASE WHEN sqlc.arg(truck_changed)::boolean THEN NULL ELSE last_lat END,
       last_lng = CASE WHEN sqlc.arg(truck_changed)::boolean THEN NULL ELSE last_lng END,
       last_speed_kmh = CASE WHEN sqlc.arg(truck_changed)::boolean THEN NULL ELSE last_speed_kmh END,
       last_heading = CASE WHEN sqlc.arg(truck_changed)::boolean THEN NULL ELSE last_heading END,
       last_moving = CASE WHEN sqlc.arg(truck_changed)::boolean THEN NULL ELSE last_moving END
 WHERE id = sqlc.arg(id);

-- name: SetDeviceKey :exec
-- Rotate: the old key stops working on the device's next request.
UPDATE gps_devices SET key_hash = sqlc.arg(key_hash), key_rotated_at = now() WHERE id = sqlc.arg(id);

-- name: IngestDevice :one
-- The ingest's device lookup (system transaction), locked so two uploads of one device apply in order.
SELECT id, tenant_id, truck_id, truck_license_plate, status, key_hash
  FROM gps_devices WHERE imei = sqlc.arg(imei)
   FOR UPDATE;

-- name: InsertFixes :exec
-- One statement per upload: every accepted point of the request (migration 0038), in batch order, so a repeated
-- (device, t) keeps its first point. -1 in hdop_x10 / sats is "not reported". received_at NULL = now().
INSERT INTO gps_fixes (device_id, recorded_at, tenant_id, truck_id, received_at, lat_e7, lng_e7, speed_dkmh, heading_ddeg,
       hdop_x10, sats)
SELECT sqlc.arg(device_id)::uuid, f.recorded_at, sqlc.arg(tenant_id)::uuid, sqlc.narg(truck_id)::uuid,
       coalesce(sqlc.narg(received_at)::timestamptz, now()), f.lat_e7, f.lng_e7, f.speed_dkmh, f.heading_ddeg,
       nullif(f.hdop_x10, -1), nullif(f.sats, -1)
  FROM (SELECT unnest(sqlc.arg(recorded_at)::timestamptz[]) AS recorded_at, unnest(sqlc.arg(lat_e7)::int4[]) AS lat_e7,
               unnest(sqlc.arg(lng_e7)::int4[]) AS lng_e7, unnest(sqlc.arg(speed_dkmh)::int2[]) AS speed_dkmh,
               unnest(sqlc.arg(heading_ddeg)::int2[]) AS heading_ddeg, unnest(sqlc.arg(hdop_x10)::int2[]) AS hdop_x10,
               unnest(sqlc.arg(sats)::int2[]) AS sats) f
ON CONFLICT DO NOTHING;

-- name: TouchDevice :exec
-- Every authenticated upload, heartbeats included: last seen, firmware, status; the live marker moves to the newest
-- point only when it is newer than the stored one (a late backlog never drags it backwards).
UPDATE gps_devices
   SET last_seen_at = now(), fw_version = sqlc.arg(fw_version), last_status = sqlc.arg(last_status),
       last_lat = CASE WHEN sqlc.narg(point_at)::timestamptz > coalesce(last_point_at, '-infinity') THEN sqlc.narg(lat) ELSE last_lat END,
       last_lng = CASE WHEN sqlc.narg(point_at)::timestamptz > coalesce(last_point_at, '-infinity') THEN sqlc.narg(lng) ELSE last_lng END,
       last_speed_kmh = CASE WHEN sqlc.narg(point_at)::timestamptz > coalesce(last_point_at, '-infinity') THEN sqlc.narg(speed_kmh) ELSE last_speed_kmh END,
       last_heading = CASE WHEN sqlc.narg(point_at)::timestamptz > coalesce(last_point_at, '-infinity') THEN sqlc.narg(heading) ELSE last_heading END,
       last_moving = CASE WHEN sqlc.narg(point_at)::timestamptz > coalesce(last_point_at, '-infinity') THEN sqlc.narg(moving) ELSE last_moving END,
       last_point_at = greatest(last_point_at, sqlc.narg(point_at)::timestamptz)
 WHERE id = sqlc.arg(id);

-- name: StopPlaces :many
-- Resolve the stop list in a single round trip. Keep unmatched positions and
-- read the billing party under the same RLS as GET /v1/hubs/{id}.
WITH nearest AS MATERIALIZED (
  SELECT i, gps_nearest_hub(lat, (sqlc.arg(lngs)::float8[])[i], sqlc.arg(radius_m)::float8) AS hub_id
  FROM unnest(sqlc.arg(lats)::float8[]) WITH ORDINALITY AS coord(lat, i)
)
SELECT coalesce(h.source_id::text, '')::text AS code, coalesce(h.name_th, '')::text AS name_th, coalesce(h.name_en, '')::text AS name_en,
       concat_ws(' — ', nullif(btrim(coalesce(c.code::text, t.code)), ''),
                        nullif(btrim(coalesce(c.name, t.name_th)), ''))::text AS linked_name
FROM nearest n
LEFT JOIN hubs h ON h.id = n.hub_id
LEFT JOIN billing_parties bp ON bp.id = h.linked_party_id
LEFT JOIN customers c ON c.id = bp.customer_id
LEFT JOIN tenants t ON t.id = bp.tenant_id
ORDER BY n.i;

-- name: CartrackHistory :many
-- One Bangkok day under the caller's tenant policies. One sample per
-- provider timestamp, ordered by device for deterministic ties.
SELECT recorded_at, lat_e7, lng_e7, speed_dkmh, heading_ddeg
  FROM cartrack_fixes
 WHERE truck_id = sqlc.arg(truck_id)
   AND recorded_at >= sqlc.arg(from_at) AND recorded_at < sqlc.arg(to_at)
 ORDER BY recorded_at, gps_vehicle_id;
