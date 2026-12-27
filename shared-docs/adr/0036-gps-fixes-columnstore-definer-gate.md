# ADR 0036 — GPS tracker points: one row per fix in a TimescaleDB columnstore, read through a SECURITY DEFINER gate

- **Status:** Accepted (2026-12-22) — implementation in branch `mv-go-GPSFIX-columnstore`
- **Deciders:** Samart Kas (product owner), Claude
- **Area:** `logitrack-api` (migration `0038_gps_fixes.sql`, `internal/fleet/gps`, `internal/etl`), web `features/gps-history`
- **Supersedes:** the storage part of [ADR 0034](0034-gps-tracker-on-the-go-stack.md) decision 2 (`gps_tracks`, one JSON row per batch) and its 0034 follow-up
- **Spec:** [`specs/mv-go/gps-fixes-columnstore.md`](../specs/mv-go/gps-fixes-columnstore.md) · evidence [`evidence/gps-fixes-columnstore/`](../evidence/gps-fixes-columnstore/run.sh)

## Context

`gps_tracks` keeps each uploaded batch (1–300 points) as a JSON array in one row; since 0034 it is a hypertable of
daily chunks. On a synthetic day of 100 trackers (1,536,000 points) it takes **88.6 B per point**, 114 GiB for 1,000
trucks over 90 days — more than the staging VM's free disk. Splitting the points into rows without compression costs
245.9 B per point. TimescaleDB's columnstore stores the same points in **8.6 B** and reads one truck's day faster
(~1.2 ms against ~2 ms), but TimescaleDB 2.32.3 refuses it on a table with row security:

```
ERROR:  columnstore cannot be used on table with row security
```

Every tenant table of `mv-go` has forced RLS (ADR 0026, Appendix C §C.3.0), so the compressed table needs another way
to keep tenants apart at the database.

## Decision

1. **`gps_fixes`, one row per point**, key `(device_id, recorded_at)`; integers of 1e-7 degree, 0.1 km/h, 0.1 degree,
   HDOP ×10, NULL for an unreported quality; `tenant_id` and `truck_id` frozen at ingest as before. A retried request,
   overlapping batches and a repeated point all collapse with `ON CONFLICT DO NOTHING` (the first point stays). The
   device still gets per-batch acks `{imei}_{tFirstSec}`: the wire contract v1 and the firmware do not change.
2. **Columnstore on TimescaleDB (Community license)**: daily chunks in the private schema `gps_chunks`, `segmentby
   tenant_id, device_id, truck_id`, `orderby recorded_at`, compressed by a policy after 3 days (the tracker's queue
   holds ~72 h; later points still land in compressed chunks). On plain PostgreSQL (CI) or the Apache build the same
   table stays uncompressed.
3. **No RLS on `gps_fixes`; a SECURITY DEFINER gate instead.** Nobody but the migrator reads the table directly:
   `logitrack_app` may only `INSERT` (the ingest's system transaction), `logitrack_etl` `SELECT, INSERT` (its
   transactions already bypass tenancy), no role has USAGE on `gps_chunks`. Reads go through
   `gps_truck_fixes(truck, from, to)`, owned by `logitrack_rls_definer` like `driver_directory()`, whose predicate is
   the G-tenant policies of `app_rls_tenant_table` (`p_bypass`, `p_tenant_staff`, `p_not_quarantine`) written out.
   `logitrack_readonly` may execute it and sees rows only under the bypass GUC. **Changing the G-tenant generator
   means changing this function too**; the migration test compares the gate with the RLS visibility of `gps_devices`
   for staff, contractor reach, other tenants, drivers, the quarantine tenant and the bypass.
4. **`gps_tracks` is migrated and dropped** in the same migration (every point copied, counted, then the table is
   dropped). Down rebuilds 5-minute batches with every point; mode, firmware and the per-batch plate are lost.
5. **`GET /v1/gps/tracks` keeps its shape**: one source per day as one track (`mode: "tracker"` or `"snapshot"`), the
   points of the Bangkok day exactly (no lookback), the truck's current plate.

## Consequences

**Positive**
- Tracker history fits the VM for 1,000 trucks over 90 days (~11 GiB on the evidence data, before WAL and backups).
- A day reads from one index on the compressed segments; there is no batch boundary left to widen the day for.
- The ingest is one `INSERT … SELECT unnest(…)` per request.

**Negative / risks**
- `gps_fixes` is the first tenant table without RLS that is not service-layer-exempt: its isolation lives in one SQL
  function, kept equal to the generator by a test, not by PostgreSQL.
- sqlc cannot type a table function: the read is a hand-written pgx query (as `driver_directory()`).
- Compression depends on the VM's TimescaleDB license (`SHOW timescaledb.license` must be `timescale`); with the
  Apache build the migration only notices and keeps the table uncompressed.
- The route page loses the per-batch plate and mode (it used neither, apart from naming the source).

## Alternatives considered

- **Keep the JSON batches (spec `gps-history-capacity`)** — 88.6 B per point, no compression possible beyond TOAST
  (a batch is too short for lz4 to help: 89.8 B). Rejected for the fleet size the owner plans.
- **Rows per point with RLS, uncompressed** — 245.9 B per point, more than the batches. Rejected.
- **Service-layer exemption (as `jobs`, `outbox_events`)** — `logitrack_app` would `SELECT` the table and Go alone
  would filter tenants; one missed filter leaks another tenant's routes. Rejected for the definer gate.
- **A hot RLS table plus a cold compressed copy** — two write paths and a union on every read. Rejected.

## Related

- ADR 0033 (wire contract v1), ADR 0034 (the tracker on Go), ADR 0026 (tenancy), Appendix C §C.3.3 (definer hand-over)
- Specs: `specs/mv-go/gps-fixes-columnstore.md`, `specs/mv-go/gps-history-capacity.md`, `specs/gps-route-history.md`
