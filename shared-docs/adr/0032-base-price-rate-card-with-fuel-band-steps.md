# ADR 0032 — Base-price rate card with fuel band steps, and same-day correction (main's ADR 0029)

- **Status:** Accepted (2026-11-30) — records on `mv-go` the decision `main` took as its ADR 0029 (2026-11-16, commits
  `1bb2a9ab` and `c513e229`); the number 0029 is taken here by the Go migration, hence this ADR
- **Deciders:** Samart Kas (product owner, on `main`), Claude (the Go port)
- **Area:** `logitrack-api` (`internal/billing/compute`, rate tables, ETL, customers), `logitrack-web` (rate card,
  customer form, `lib/billingCompute.ts` + `functions/src` copies)

## Context

CJSF's contract (zone 03, `เรทน้ำมันเขต 03 WRT.xlsx`) prices every route at a **base price** for diesel 42.01–44.00 and
moves it **±0.70 % per ฿2.00 band, compounded, each step rounded to ฿5 from the previous rounded price**. Until then a
rate card held the final price and a fuel round moved every route by one THB amount per trip (or a multiplier), which an
admin recomputed by hand for each band.

`main` also found that a correction re-imported for the **same effective day** never took effect: the selectors
compared the raw effective instant, so a row stored at 07:00 ICT (the pre-2026-08-09 convention) always outranked a
correction stored at 00:00, and between equal instants the order was Firestore's. ADR 0009 §9 records the fix.

Production runs `main`, so the Go engine follows `main`.

## Decision

1. **Per-customer opt-in.** `customers.fuel_pricing_*` (Firestore `customers.fuelPricing`): model `base_band_step` and
   the terms — anchor band lower bound (42 = 42.01–44.00), band width (2), step in integer basis points (70 = 0.70 %),
   rounding unit (5). Prices never read it; the forms do.
2. **What a rate card means.** `customer_rate_entries.price_basis` is `final` (every earlier row: fuel included) or
   `base` (the price at the anchor band). A band-step customer's imports and manual rows are `base`.
3. **Band-step rounds.** A fuel round with `pricing_model = 'base_band_step'` states only the reference diesel price; the
   API finds its band under the customer's terms (`StepBandIndex`, upper-inclusive) and **freezes the step and the
   terms on the round**, so a later change of terms never reprices it. It stores ×1 +0 so a reader that predates this
   sees no surcharge.
4. **Price.** `compute.PriceForRound` is the one place a card and a round become a price:
   - final card + legacy round (or none) → `Round2(rate × mult + add)`, unchanged;
   - base card + band-step round → `PriceAtBandStep` (each step from the previous rounded price, round half up to the
     unit, in exact integer-valued doubles: ฿2,500 × 1.007 = 2,517.5 → 2,520), stored as mult 1 and
     add = final − base, so `base × mult + add = final` holds on every snapshot;
   - base card, no round → the base price;
   - **any other pairing is unpriced** (`no_rate`), with a mismatch that names the fix: `final_rate_with_band_step_round`
     (import the base price), `base_rate_with_legacy_round` (announce a band-step round), `invalid_band_step_round` (void
     and announce again). A multi-drop trip with one such leg is unpriced as a whole.
   - SUPPLEMENTARY trips take no fuel round, so a base card prices at its base.
5. **Provenance.** A band-step price carries `fuel_pricing_model`, `fuel_band_step`, `fuel_step_basis_points` and the
   ฿2.00 band of its step on `trip_billing_snapshots`; the invoice legend prints `ขั้น +1 (+0.7%/ขั้น)` or `ราคาฐาน`
   instead of one THB amount (`documents.FormatRoundAdjustment`).
6. **R16 is main's order (ADR 0009 §9).** Rate cards and fuel rounds of one Bangkok effective **day** price by the
   **later write** — `imported_at`, else `created_at`, else the ms of an `rc_<ms>` / `manual_<ms>` import id — then the
   greater id (a migrated row's Firestore document id). The before-every-row fallback takes the earliest day, then the
   same order. Standby rates are edited in place, not announced, and keep the earlier order (legacy document id
   ascending, then `created_at`, then id). This replaces the Go golden contract of 2026-10, where the first-created row
   won; the golden vectors are now exported from `main`'s TypeScript and Go matches them (`billingCompute.json`,
   `billingBandStep.json`).
7. **ETL.** Migration 0030 adds the columns; rows loaded before it keep the defaults until their document's next load,
   which `trg_announcement_void_only` lets an ETL load (and nothing else) fill in. A round that says band-step but lost
   its step or terms loads with the model and no terms, so pricing refuses it rather than reading it as ×1 +0.

## Consequences

- A same-day re-import now corrects the day without a void, in Go as on `main`. Voiding the superseded row stays the
  clean record (ADR 0009 §1).
- **Prices that can move under the new R16**, on the next price or recompute of a trip (nothing is repriced by this
  change): a trip whose route (party, hub, destination, class, หลัก/เสริม) has two or more live cards on the effective
  day that prices it, or whose party has two or more live fuel rounds on that day, when the row written last is not the
  one the old order chose; and a trip dated before every card of its route whose earliest day has two or more cards.
  The count on a database is the query in the PR that introduced this ADR. Until a CJSF base price and band-step round
  are announced, ADR 0032's pricing changes no price (every stored row is `final`, every round legacy).
- The frozen rule (`compute.IsFrozen`) is unchanged: a band-step SUPPLEMENTARY price carries no fuel.
- `lib/billingCompute.ts` and `functions/src/core/billingCompute.ts` are `main`'s again and stay identical but for line 3.

## Alternatives considered

- **Keep the 2026-10 Go order (first created wins).** Rejected: production prices by `main`'s rule, and a staging
  price that disagrees with production is a false reconciliation finding.
- **Store the final price of every band.** Rejected on `main`: 11 rows per route per round, and a typo in one cell is
  invisible; the matrix import re-derives every column and blocks on any mismatch instead.
- **A new unpriced reason for the mismatch.** Not taken: the stored reason stays `no_rate` (as `main` stores none); the
  mismatch travels as the error text of the compute response, so no CHECK, ETL vocabulary or parity code changes.

## Related

- `main`'s ADR 0029 (not in this repository), [ADR 0009](0009-multiple-rate-rounds-within-one-billing-period.md) §9,
  [ADR 0029](0029-migrate-firebase-stack-to-go-postgres.md) (the Go migration).
