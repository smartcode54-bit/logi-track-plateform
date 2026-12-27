# ADR 0034 — GPS tracker on the Go stack (ingest on the public listener, PostgreSQL rows, live marker on the device)

- **Status:** Accepted (2026-12-04) — implementation in PR `mv-go-GPS-devices-ingest` (+ `mv-go-GPS-route-history`)
- **Deciders:** Samart Kas (product owner), Claude
- **Area:** `logitrack-api` (`internal/fleet/gps`, migration `0032_gps_tracker.sql`, `internal/etl`), web Security Center + route history on Go

## Context

[ADR 0033](0033-gps-tracker-telemetry-ingest.md) (main's ADR 0032) built our tracker's upload on Firebase: a Cloud
Function `ingestGpsTrack`, Firestore `gps_devices` / `gps_device_keys` / `gps_tracks`, and the live marker in
`vehicle_locations/lt_{imei}`. The `mv-go` strangler ([ADR 0029](0029-migrate-firebase-stack-to-go-postgres.md)) keeps Firebase for
Storage and FCM only, so the same feature has to live in Go and PostgreSQL. Three things on `mv-go` do not fit the
Firebase design as is:

- the public listener only serves fixed prefixes (`ingress.PublicPrefixes`), and `/public/v1/*` was reserved for
  HMAC-signed third-party webhooks that persist and acknowledge before any business logic (Appendix B §B.2.24);
- `vehicle_locations` holds one row per truck keyed by its Cartrack unit, and `cartrack.sync` prunes every row whose
  truck no longer holds that unit id every 3 minutes;
- every row carries a frozen `tenant_id` (ADR 0026), which ADR 0033 left as a follow-up.

The firmware (0.5.x) and its wire contract v1 must stay unchanged: moving a device to Go is a new URL in its NVS.

## Decision

1. **Ingest:** `POST /public/v1/gps/tracks?d={imei}` (or `X-Device-Id`) with `Authorization: Bearer <device key>`, on
   the public listener (`/public/v1` was already in `PUBLIC_ROUTE_GROUPS`, nginx and Caddy). The device key is the
   access control, as on main; this route is **not** a signed webhook, so the §B.2.24 middleware (HMAC, outbox,
   async consumer) does not apply: the device needs per-batch acks in the answer, so the request writes
   synchronously in **one system transaction** (`internal/fleet/gps` joins the `WithSystem` allow-list). Same limits,
   validation and answers as main: 401 unknown device / wrong key, 403 disabled, 400 bad envelope, 413 over 64 KB,
   503 on a write failure (the device retries the whole request); 200 `{ok, accepted, rejected, serverTime}` as a
   bare object, not the API's `{data}` envelope.

   > **As-built note (2026-12-24)** — `accepted` / `rejected` are a report of the outcome; the firmware does not
   > read them, only the HTTP status (`logitrack-firmware/src/gps_web/uplink.cpp:158-176`). Deleting every sent
   > batch on **200** is safe because (`logitrack-api/internal/fleet/gps/ingest.go:43-122`):
   > - all rows of the request are written in one DB transaction;
   > - if the write fails there is no 200, and the device sends the whole request again (a retried batch does not
   >   create a second row);
   > - a `rejected` batch failed validation, so resending it would not help. The server logs the IMEI, batch index
   >   and reason, not the points; that batch is gone for good.
2. **Storage:** `gps_devices` (one row per IMEI, unique across tenants) with the key hash folded in (`key_hash`,
   sha256; Firestore kept it in a separate collection only because rules are per document — no Go read returns the
   column) and `gps_tracks` (one row per batch, append only, `track_key = {imei}_{tFirstSec}` unique →
   `ON CONFLICT DO NOTHING` makes a retry idempotent; `points` JSON in wire order (jsonb until migration 0034)
   `[t, lat, lng, spd, crs, hdop|null, sats|null]`; `truck_id` frozen at ingest).
3. **Live marker:** the device row keeps its newest fix (`last_point_at`, `last_lat`, …), moved only forward in time,
   instead of a row in `vehicle_locations` (which the Cartrack prune would delete). Binding the device to another
   truck clears it, as main deletes `lt_{imei}`.
4. **Tenancy:** a device belongs to the tenant that registered it; its truck must be in that tenant; each track is
   stamped with the device's tenant at ingest. RLS G-tenant on both tables. Capability `security:manage_gps_devices`
   (catalog row 87, tenant admin).
5. **Route history** (PR 2): the browser keeps main's `lib/gpsHistory.ts` (cleaning, gaps, distance, stops, with its
   tests); Go serves the raw points of one truck for one Bangkok day under RLS.
6. **Coexistence:** the ETL loads main's `gps_devices`, `gps_device_keys` (into `key_hash`) and `gps_tracks`, so a
   device keeps its key when its URL moves to Go. Nothing is written back to Firestore.

## GPS history performance follow-up (migrations 0034 and 0035)

The VM uses a TimescaleDB hypertable partitioned by `first_at`. A checked Unix-second suffix makes
`(track_key, first_at)` unique for every retry. Daily reads keep the truck/time index and ten-minute
lookback. The JSON payload stays compact because the API returns the whole array. The app sends valid
batches in one pgx batch inside the existing transaction. Live positions stay on the device row.

After detecting stops, the browser sends only their coordinates in one internal
`POST /v1/gps/stop-places` with `fleet:view_gps_history`. The response is a list of labels in input
order, with nulls for unmatched stops. The PostGIS geography index finds the nearest hub. The 300 m
cutoff uses the route's sphere radius. Labels respect the caller's access to the linked customer or
carrier. See the [VM upgrade notes](../../logitrack-api/deploy/vm/README.md#the-postgresql-18-cluster)
for extension setup, rollback and plain PostgreSQL behavior.

## Consequences

**Positive**
- The tracker moves to Go by changing one URL on the device; payload, key and history carry over.
- `gps_tracks` is a time series in PostgreSQL: route history is one indexed range read per truck per day.
- Tenancy is settled at ingest, closing ADR 0033's multi-tenant follow-up.

**Negative / risks**
- The dashboard map on Go does not show our tracker yet: `GET /v1/vehicle-locations` and its realtime merge are keyed
  by truck, and a truck may carry both a Cartrack unit and our tracker — the merge rule is a follow-up (ADR 0033 had
  two markers).
- The ingest is public and does one indexed read per request before refusing a wrong key; there is no rate limit
  bucket yet (the key is 256 bits, so this is a load risk, not a guessing one).
- `gps_tracks` grows without bound until a retention rule is chosen (ADR 0033 open question).

## Alternatives considered

- **A new public prefix (`/gps`)** — needs another widening of `PublicPrefixes`, the VM nginx, Caddy and
  `PUBLIC_ROUTE_GROUPS` for no gain. Rejected.
- **The §B.2.24 webhook pipeline (outbox + consumer)** — the device would get its acks before the rows exist, and a
  per-device key is not a provider signature. Rejected.
- **Write the live marker into `vehicle_locations`** — deleted by the next `cartrack.sync` prune and collides with a
  Cartrack row of the same truck (primary key `truck_id`). Rejected.
- **Clean the route in Go** — would re-implement and re-test main's `lib/gpsHistory.ts` for no change in what the page
  shows. Rejected for now; revisit if km per trip moves to the server (ADR 0031).

## Related

- ADR 0033 (the Firebase design and wire contract v1), ADR 0029 (strangler), ADR 0026 (tenancy)
- Specs: `shared-docs/specs/gps-tracker-telemetry-upload.md`, `shared-docs/specs/gps-route-history.md`
- Appendix B §B.2.24 (`/public/v1`), Appendix C §C.3.2 (`WithSystem` allow-list)
