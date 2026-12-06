//go:build integration

package billing_test

import (
	"net/http"
	"net/url"
	"slices"
	"testing"
)

// A route edited after pricing (main 0d7492a2, billingRouteDrift): GET /v1/billing/rows flags the priced trip whose task
// now resolves to another route — route_changed (in repairTripIds) or, on a frozen price, route_changed_frozen (a human
// check) — and a forced recompute prices it on the new route, which clears the flag.
func TestRowsRouteChangedAfterPricing(t *testing.T) {
	w := newWorld(t)
	w.pricingFixture() // party X: plan basis, SPK-GW → SPK890103 1000 PRIMARY / 800 เสริม from 2026-09-01
	w.hub("SPK890174", "ห้วยขวาง10", "")
	w.importRows("ta.o", w.partyX, "2026-09-01", rateRow("SPK-GW", "SPK890174", "6 Wheels", 1100, ""))
	plan, delivered := bkk(2026, 9, 10, 8, 0), bkk(2026, 9, 10, 15, 0)
	tripA, taskA := w.deliveredTrip(w.O, w.partyX, "DRIFT-A", "6WH", "PRIMARY", plan, delivered)
	tripB, taskB := w.deliveredTrip(w.O, w.partyX, "DRIFT-B", "6WH", "SUPPLEMENTARY", plan, delivered)
	tripC, _ := w.deliveredTrip(w.O, w.partyX, "DRIFT-C", "6WH", "PRIMARY", plan, delivered)
	tok := w.login("ta.o")
	for _, id := range []string{tripA, tripB, tripC} {
		expect(t, w.post("/v1/trips/"+id+"/billing/compute", tok, map[string]any{}), http.StatusOK, "")
	}
	// The destination is edited after pricing, by its Thai name (the pricer resolves it to SPK890174).
	w.exec(`UPDATE tasks SET destination_raw = 'ห้วยขวาง10' WHERE id = ANY($1::uuid[])`, []string{taskA, taskB})

	month := url.Values{"customerId": {w.customerX}, "year": {"2026"}, "month": {"9"}}
	byNo := func(r resp) map[string]map[string]any {
		out := map[string]map[string]any{}
		for _, row := range rowList(r) {
			out[str(row["tripNo"])] = row
		}
		return out
	}
	hasFlag := func(row map[string]any, f string) bool {
		flags, _ := row["flags"].([]any)
		return slices.Contains(flags, any(f))
	}
	issues := func(r resp) map[string]any { m, _ := r.data()["issues"].(map[string]any); return m }

	r := w.rows("ta.o", month)
	expect(t, r, http.StatusOK, "")
	rows := byNo(r)
	a, b, c := rows["DRIFT-A"], rows["DRIFT-B"], rows["DRIFT-C"]
	if a == nil || b == nil || c == nil {
		t.Fatalf("rows %s", r.raw)
	}
	drift, _ := a["routeDrift"].(map[string]any)
	if !hasFlag(a, "route_changed") || hasFlag(a, "route_changed_frozen") || drift == nil || drift["destination"] != true ||
		drift["origin"] != false || str(drift["taskOrigin"]) != "SPK-GW" || str(a["lookupDestinationCode"]) != "SPK890103" {
		t.Fatalf("A: %v", a)
	}
	if !hasFlag(b, "route_changed_frozen") || hasFlag(b, "route_changed") || b["routeDrift"] == nil {
		t.Fatalf("B (เสริม, frozen): %v", b)
	}
	if hasFlag(c, "route_changed") || hasFlag(c, "route_changed_frozen") || c["routeDrift"] != nil {
		t.Fatalf("C (unchanged): %v", c)
	}
	is := issues(r)
	repair, _ := is["repairTripIds"].([]any)
	if num(is["routeChanged"]) != 1 || num(is["routeChangedFrozen"]) != 1 || !slices.Contains(repair, any(tripA)) ||
		slices.Contains(repair, any(tripB)) {
		t.Fatalf("issues %v", is)
	}

	// The repair: a forced recompute prices A on the task's route; B's frozen price stays and stays flagged.
	expect(t, w.post("/v1/trips/"+tripA+"/billing/compute", tok, map[string]any{"forceRecompute": true}), http.StatusOK, "")
	if s := w.snap(tripA); est(s) != 1100 {
		t.Fatalf("A repriced: %+v", s)
	}
	r = w.rows("ta.o", month)
	expect(t, r, http.StatusOK, "")
	rows = byNo(r)
	if a := rows["DRIFT-A"]; hasFlag(a, "route_changed") || a["routeDrift"] != nil || str(a["lookupDestinationCode"]) != "SPK890174" {
		t.Fatalf("A after repair: %v", a)
	}
	if is := issues(r); num(is["routeChanged"]) != 0 || num(is["routeChangedFrozen"]) != 1 {
		t.Fatalf("issues after repair %v", is)
	}
}
