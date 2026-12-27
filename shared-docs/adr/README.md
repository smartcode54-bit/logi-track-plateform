# Architecture Decision Records (ADRs)

The single canonical home for architecture decisions on LogiTrack. Read
[0000-adr-conventions.md](0000-adr-conventions.md) before adding one — it defines numbering, filename,
required sections, status vocabulary, and the glossary rule.

Companion glossary: [../glossary.md](../glossary.md).

## Canonical ADRs (`shared-docs/adr/`)

| # | Title | Status |
|---|-------|--------|
| [0000](0000-adr-conventions.md) | ADR & glossary conventions (one standard) | Accepted 2026-07-15 |
| [0001](0001-checkin-time-on-trip-records.md) | Denormalize check-in time onto `trip_records`; drive the Driver Monitor "Check-in" column by it | Accepted 2026-07-15 (impl pending) |
| [0002](0002-edit-job-category-on-delivered-trip.md) | Edit หลัก/เสริม on a delivered trip (re-derive price via an atomic admin callable) | Accepted 2026-07-15 (impl pending) |
| [0003](0003-edit-forms-fail-loudly-on-legacy-docs.md) | Edit forms fail loudly on legacy docs (never relax the schema to make old data saveable) | Accepted 2026-07-17 (shipped to prod) |
| [0004](0004-shared-oninvalid-handler-for-all-forms.md) | One shared `onInvalid` handler for every form (close the class, not the instance) | Accepted 2026-07-17 (dev verified) |
| [0005](0005-truck-plate-filter-billing-document-driver-monitor.md) | Filter by truck licence plate on Billing Document and Driver Monitor (identity, provenance, and the invoice guard) | Accepted 2026-07-20 (impl local, pending verify) |
| [0006](0006-origin-destination-filter-driver-monitor.md) | Filter by origin and destination on Driver Monitor (place identity over free text) | Accepted 2026-07-20 (impl local, pending verify) |
| [0007](0007-mobile-forced-update-pipeline.md) | Mobile forced-update pipeline (announce with the build, enforce with a button) | Accepted 2026-07-28 (impl local, pending verify) |
| [0008](0008-standby-billing-visibility-and-recompute-semantics.md) | Standby billing: self-contained records, a service-completion billing date, and draft-only recompute | Accepted 2026-08-04 (impl pending) |
| [0009](0009-multiple-rate-rounds-within-one-billing-period.md) | Multiple rate rounds inside one billing period (fuel bands, half-open dates, immutable announcements) | Accepted 2026-08-04 (impl pending) |
| [0010](0010-job-category-carried-on-trip-independent-of-billing.md) | jobCategory must live on the trip independently of billing (seed at creation, display falls back to the task, fail loud) | Accepted 2026-08-09 (impl local, pending verify) |
| [0011](0011-helper-pay-data-model.md) | Helper / training-day pay — data model (`tasks.helperDriverIds`) | Accepted 2026-06-24 |
| [0012](0012-helper-day-window.md) | Helper / training-day pay — the "day" is a 12:00→11:59 work window | Accepted 2026-06-26 |
| [0013](0013-payroll-lineitem-breakdown.md) | Payroll line items carry a self-contained breakdown | Accepted 2026-06-26 |
| [0014](0014-cash-advance.md) | Cash advance (เบิกล่วงหน้า) — recorded, deducted next pay round | Accepted 2026-06-26 (impl pending) |
| [0015](0015-supplementary-trips.md) | Supplementary trips (เที่ยวเสริม) — jobCategory, separate rate card, frozen pricing | Accepted 2026-06-30 |
| [0016](0016-explicit-job-category-at-assign.md) | Explicit หลัก/เสริม selection at task assign time (supersedes 0015 #3) | Accepted 2026-07-02 |
| [0017](0017-retire-bmad-wds-tooling.md) | Retire the BMAD/WDS tooling vendored into the repo | Accepted 2026-08-09 |
| [0018](0018-driver-self-download-trip-photos.md) | Driver self-download of trip evidence photos to the phone gallery (bulk, workflow-ordered, own trips only; incident photos added by amendment) | Accepted 2026-08-22 (shipped 2026-08-23) |
| [0019](0019-app-screenshots-as-mandatory-evidence.md) | Customer-app screenshots as mandatory, un-overlaid evidence at check-in, loading, and delivery | Accepted 2026-08-23 (impl pending) |
| [0020](0020-buzzebee-last-mile-distribution.md) | Buzzebee last-mile distribution domain (order as SSOT + conservation of goods) | Accepted 2026-08-25 (impl pending, branch `feature/buzzebee-distribution`) |
| [0021](0021-transactional-email-smtp-workspace.md) | Transactional email via a Google Workspace SMTP callable | Accepted 2026-08-25 (impl pending, branch `feature/buzzebee-distribution`) |
| [0022](0022-phone-gps-fallback-for-trucks-without-device.md) | Phone-GPS fallback for trucks without a hardware GPS device | Accepted 2026-08-25 (impl pending, branch `feature/buzzebee-distribution`) |
| [0023](0023-buzzebee-distribution-billing.md) | Buzzebee distribution billing (per-pack × zone × tier + per-trip minimum + fuel surcharge) | Accepted 2026-08-25 (impl pending) |
| [0024](0024-buzzebee-distribution-on-supabase.md) | Buzzebee distribution on Supabase (Postgres): the first SQL-native domain | Accepted 2026-08-25 (impl pending) |
| [0025](0025-customer-line-group-notifications.md) | Customer/partner LINE group notifications (Flex card at check-in / delivered / standby, token-gated evidence gallery) | Accepted 2026-09-06 (shipped to dev) |
| [0026](0026-multi-tenant-carrier-isolation.md) | Multi-tenant carrier isolation — opening the platform to TTP and its subcontractors (`tenantId` frozen on the row, `platform_admin` split from tenant admin) | Accepted 2026-09-11 (impl pending) |
| [0027](0027-plan-date-billing-axis.md) | Per-customer plan-date billing axis — bill by the plan date (`tasks.date` → `trip_records.billingDate`), not the delivery instant, for opt-in customers (CJSF) | Accepted 2026-09-12 (Phase 1 impl local, pending verify) |
| [0028](0028-plan-date-vs-actual-work-date.md) | Plan date vs actual work date — keep them separate; `checkInAt` is the actual date, plan date is the billing/filter axis; add no `actualDate` field, no override, no flag | Accepted 2026-09-12 (no code change) |
| [0029](0029-migrate-firebase-stack-to-go-postgres.md) | Replace the Firebase stack with Go + Fiber v3 + PostgreSQL 18 (strangler per domain, web first, mobile last; own auth, multi-tenant RBAC, Next.js BFF) | Proposed (2026-10-09) |
| [0030](0030-platform-support-access.md) | Read-only platform support sessions with tenant-controlled disclosure (masked unless the tenant turns support access on) |
| [0031](0031-per-trip-pnl-contribution-model.md) | Per-trip P&L — contribution per trip (fuel on job distance × truck ฿/km, P&L-own driver rate, helper-day split, maintenance accrual); fixed costs, off-plan-km fuel and maintenance variance at month level; actual work date; own trucks only; computed on read | Accepted 2026-11-16 (impl pending) |
| [0032](0032-base-price-rate-card-with-fuel-band-steps.md) | Base-price rate card with fuel band steps (main's ADR 0029, renumbered: 0029 here is the Go migration) — per-customer opt-in (CJSF): the card holds the base price, a round states only the diesel price, each ฿2 band moves ±0.7% compounded rounded to ฿5; base/final pairing guard; R16 follows ADR 0009 §9 (same day: the row written last wins) | Accepted (2026-11-30) |
| [0033](0033-gps-tracker-telemetry-ingest.md) | GPS tracker telemetry ingest (main's ADR 0032, renumbered: 0032 here is the band-step rate card; firmware and main-side docs still cite it as 0032) — 2 s samples, 30 s batches (parked 60 s / 5 min), HTTPS into `ingestGpsTrack`, per-device key (sha256 only), one idempotent `gps_tracks` doc per batch, truckId frozen at ingest | Accepted 2026-12-01 (impl local, pending deploy) |
| [0034](0034-gps-tracker-on-the-go-stack.md) | GPS tracker on the Go stack — ingest `POST /public/v1/gps/tracks` (device key, wire v1 unchanged, one system transaction), `gps_devices` (key hash folded in) + append-only `gps_tracks` in PostgreSQL, live marker on the device row (not `vehicle_locations`), tenant frozen at ingest, route cleaning stays in the browser | Accepted 2026-12-04 |
| [0035](0035-mobile-loading-submission-retry-and-seal-dedup.md) | Mobile offline Loading-phase submission — Check-in queue block + seal-duplicate false positive (branch ADR-0007, renumbered: 0007 is the forced-update pipeline) | Proposed (2026-07-06) |
| [0036](0036-gps-fixes-columnstore-definer-gate.md) | GPS tracker points — one `gps_fixes` row per fix in a TimescaleDB columnstore (compressed after 3 days, ~8.6 B/point); no RLS (TimescaleDB refuses it), reads through the SECURITY DEFINER `gps_truck_fixes()` with the G-tenant predicate; `gps_tracks` migrated and dropped | Accepted 2026-12-22 |

**Next free number: `0037`.** Take the next unused number, never reuse or renumber (see
[conventions](0000-adr-conventions.md)).

## Migrated from BMAD (formerly `logitrack-web/_bmad-output/planning-artifacts/adr/`)

The six module-scoped ADRs the BMAD pipeline produced for the **driver-compensation** module were
**migrated into the canonical set above as 0011–0016** on 2026-08-09, and the BMAD output folder was
retired — see [0017](0017-retire-bmad-wds-tooling.md). Mapping: `ADR-0001`→`0011`, `ADR-0002`→`0012`,
`ADR-0003`→`0013`, `ADR-0004`→`0014`, `ADR-0005`→`0015`, `ADR-0006`→`0016`. Their planning companions
(PRD, architecture, epics, stories, decision-log) now live under
[`../driver-compensation/`](../driver-compensation/). There is no longer a second ADR namespace.
