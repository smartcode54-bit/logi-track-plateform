# ADR 0033 — GPS tracker telemetry ingest (2 s samples, 30 s batches, HTTPS into a Cloud Function, per-device key) (main's ADR 0032)

- **Status:** Accepted (2026-12-01) — implementation local, pending deploy + on-truck verify
- **Deciders:** Samart Kas (product owner), Claude
- **Area:** logitrack-firmware, Cloud Functions, Firestore (`gps_devices`, `gps_device_keys`, `gps_tracks`, `vehicle_locations`), Security Center web

## Context

Our own in-truck tracker (ESP32-S3 + SIMCom A7608SA-H, AIS SIM — `logitrack-firmware`, v0.3.0) gets
a GNSS fix, A-GNSS, cell-tower fallback and NTP time, but only serves it over local WiFi
(`src/gps_web/main.cpp`). The only truck position in the platform comes from Cartrack
(`functions/src/cartrack.ts` — every 3 min, latest position only into `vehicle_locations/{GPSVehicleId}`;
no route history). `database-migration-plan.md` keeps `vehicle_locations` in Firestore because of its
write rate. The Firestore DB (asia-southeast3) supports no document triggers, so any processing must
happen inside the request that writes.

A device has no Firebase Auth user and no App Check, the repo is public (no secret may be compiled in
from a tracked file), and the SIM is billed per MB, where per-request overhead (TLS handshake, HTTP
headers) dominates the payload.

## Decision

1. **Sampling:** one point every **2 s** while moving, from GNSS (timestamp = GNSS UTC). No fix → no
   point; cell-tower (CLBS) positions are never route points.
2. **Parked mode:** speed < 3 km/h and < 30 m from an anchor for 60 s → 1 point / 60 s and one send
   every 5 min; speed ≥ 5 km/h or > 50 m from the anchor → back to 2 s, next send within 30 s.
3. **Batching:** one batch every **30 s** (moving) / 300 s (parked). Batches without points are still
   sent as a status heartbeat but never stored as history.
4. **Transport:** HTTPS `POST` straight into an `onRequest` Cloud Function `ingestGpsTrack`
   (asia-southeast1). No MQTT broker, no new infrastructure. Wire payload **v1** uses compact arrays
   `[tUnixSec, lat, lng, speedKmh, courseDeg, hdop, sats]`; a breaking payload change bumps the
   firmware **major** version.
5. **Device identity + auth:** device id = modem IMEI (`AT+CGSN`). Each device gets a random 32-byte
   key issued by an admin callable and shown **once**; Firestore stores only `sha256(key)` in
   `gps_device_keys/{imei}` (client read/write `false`), compared with `timingSafeEqual`. The key lives
   in device NVS, entered through the device's local web page. Disabled device → 403.
6. **Storage:** one `gps_tracks` doc per batch, id `{imei}_{tFirstSec}`, written with `create()` so a
   retried upload is idempotent. `truckId` is **frozen at ingest** from `gps_devices`. Latest position
   goes to `vehicle_locations/lt_{imei}` in the Cartrack shape (+ `source: "logitrack_gps"`), only if
   newer than what is stored, so late backlog never drags the marker backwards.
7. **Offline:** unsent batches queue in RAM and are mirrored to LittleFS (survive power loss), sent
   oldest-first up to 40 batches per request; the server acks per batch.

   > **As-built note (2026-12-24)** — the decision above is kept as written; the firmware differs:
   > - A request carries at most **30 batches / 24 KB** of body. The server limit is separate and unchanged
   >   (40 batches / 64 KB).
   > - Closed batches live **on flash only** (LittleFS, no RAM mirror). Only the batch still being filled is in RAM.
   > - The device does not act on per-batch acks: on **HTTP 200** it deletes **every batch of the request**
   >   (see [ADR 0034](0034-gps-tracker-on-the-go-stack.md) §1). A 400 also drops the whole request.

## Consequences

**Positive**
- Full route history at 2 s resolution — the base for route replay and real km per trip (ADR 0031).
- Existing dashboard map shows our trucks with no query change.
- Per-device revocation (rotate / disable) without touching other devices.
- ~3 Firestore writes per request (≈ 125k/truck/month, well under $1).

**Negative / risks**
- `AT+HTTP*` opens a new TLS session per request; estimated > 200 MB/truck/month. Must be measured;
  if over budget switch the device to a persistent TLS socket (`AT+CCH*` + HTTP keep-alive) — the
  wire contract and server stay the same.
- A truck with both Cartrack and our tracker shows two markers (labelled by source) until a merge rule
  is decided.
- `engineOn` on our docs is a proxy (`moving`) until an ignition line is wired.
- `gps_tracks` grows without bound until a retention rule is chosen.

**Follow-ups:** ~~route replay page~~ (done 2026-12-01 — spec `gps-route-history`, `/app/gps-history`); km per trip into P&L; retention/TTL; `tenantId` on device + tracks
(ADR 0026); ignition sense; event-triggered sends.

## Alternatives considered

- **Sample every 1 min** — route cuts corners, P&L km under-counted, short stops missed. Rejected.
- **Send every 2 s (real-time)** — per-request overhead multiplies data cost 15×; freight does not need
  it. Rejected. (Earlier the same day 1-min batches were chosen; revised to 30 s for a fresher map.)
- **MQTT** — cheaper on the wire with a persistent session, but needs a broker we do not run. Rejected
  for now; revisit only if HTTPS keep-alive is not enough.
- **Reuse `trucks.GPSVehicleId`** for the IMEI — mixes with Cartrack sync and has nowhere safe to keep
  the key. Rejected in favour of `gps_devices`.
- **Supabase/Postgres for points** — better for time series, but the migration plan keeps location
  data in Firestore and no SQL phase is triggered. Rejected for now.
- **Append points into one doc per truck-hour** — fewer docs, but retries are not idempotent and
  `arrayUnion` dedups identical points. Rejected.

## Related

- Spec: [`../specs/gps-tracker-telemetry-upload.md`](../specs/gps-tracker-telemetry-upload.md)
- ADR 0031 (P&L km — future consumer), ADR 0026 (multi-tenant), ADR 0022 (phone-GPS fallback, branch)
- `functions/src/cartrack.ts` (`vehicle_locations` shape), `functions/src/tripEvidence.ts` (public `onRequest` + token)
