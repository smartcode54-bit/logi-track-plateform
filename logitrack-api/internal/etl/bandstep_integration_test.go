//go:build integration

package etl

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/etl/dump"
)

// The fields main writes for base prices stepped by fuel bands (main's ADR 0029, ADR 0032 here) load into the 0030
// columns: customers.fuelPricing, customer_rate_entries.priceBasis, a band-step round's pricingModel / bandStep /
// bandStepParams. A round that says band-step but lost its step or terms keeps the model with NULL terms (pricing
// refuses it), never a ×1 +0 legacy round; a rate card loaded before 0030 takes its basis on the next load of its
// document, which trg_announcement_void_only allows an ETL load and nothing else.
func TestBandStepFieldsLoad(t *testing.T) {
	h := newSyncHarness(t)
	fx, err := dump.OpenDir(filepath.Join("..", "..", "cmd", "etl", "testdata", "firestore-fixtures"))
	if err != nil {
		t.Fatal(err)
	}
	fixture := func(coll, id string) dump.Doc {
		docs, err := fx.Read(coll)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range docs {
			if d.ID == id {
				return d
			}
		}
		t.Fatalf("no fixture %s/%s", coll, id)
		return dump.Doc{}
	}
	ut := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	ts := func(s string) dump.Timestamp {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return dump.Timestamp{Time: v}
	}
	terms := map[string]any{"anchorBandLowerThb": int64(42), "bandWidthThb": int64(2), "stepBasisPoints": int64(70), "roundToThb": int64(5)}
	load := func(docs map[string][]dump.Doc) {
		t.Helper()
		ut = ut.Add(time.Hour) // a later _updateTime: each document is applied again
		dir := t.TempDir()
		w, err := dump.NewWriter(dir, ut.Add(time.Minute), "p", "")
		if err != nil {
			t.Fatal(err)
		}
		for coll, ds := range docs {
			for i := range ds {
				ds[i].UpdateTime = ut
			}
			if err := w.WriteCollection(coll, false, ds); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		d, err := dump.OpenDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := h.e.Load(h.ctx, d, LoadOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	with := func(d dump.Doc, kv map[string]any) dump.Doc {
		f := map[string]any{}
		for k, v := range d.Fields {
			f[k] = v
		}
		for k, v := range kv {
			if v == nil {
				delete(f, k)
			} else {
				f[k] = v
			}
		}
		d.Fields = f
		return d
	}

	cjsf := fixture("customers", "cust_cjsf")
	spxA := fixture("customer_rate_entries", "rate_spx_a") // loaded before 0030's columns existed in Firestore
	round := func(id string, kv map[string]any) dump.Doc {
		f := map[string]any{"customerId": "cust_cjsf", "effectiveFrom": ts("2026-11-30T17:00:00Z"), "rateMultiplier": int64(1),
			"addThbPerTrip": int64(0), "referenceFuelPriceThbPerLitre": 45.2, "fuelBandEnabled": false,
			"createdAt": ts("2026-11-30T03:00:00Z")}
		for k, v := range kv {
			f[k] = v
		}
		return dump.Doc{ID: id, Path: "customer_fuel_rate_adjustments/" + id, CreateTime: ut, Fields: f}
	}
	load(map[string][]dump.Doc{
		"customers": {with(cjsf, map[string]any{"fuelPricing": map[string]any{"model": "base_band_step", "anchorBandLowerThb": int64(42),
			"bandWidthThb": int64(2), "stepBasisPoints": int64(70), "roundToThb": int64(5)}})},
		"customer_rate_entries": {
			with(spxA, map[string]any{"priceBasis": "base"}),
			{ID: "rate_cjsf_base", Path: "customer_rate_entries/rate_cjsf_base", CreateTime: ut, Fields: map[string]any{
				"customerId": "cust_cjsf", "importId": "rc_1764475200000", "hubId": "SPK-GW", "destinationCode": "SPK890103",
				"vehicleClass": "4WJ", "rateThb": 942.5, "jobCategory": "PRIMARY", "priceBasis": "base",
				"effectiveFrom": ts("2026-11-30T17:00:00Z"), "effectiveFromDateStr": "2026-12-01",
				"importedAt": ts("2026-11-30T03:00:00Z"), "createdAt": ts("2026-11-30T03:00:00Z")}},
		},
		"customer_fuel_rate_adjustments": {
			round("fa_cjsf_step", map[string]any{"pricingModel": "base_band_step", "bandStep": int64(1), "bandStepParams": terms}),
			round("fa_cjsf_step_broken", map[string]any{"pricingModel": "base_band_step", "bandStep": 1.5,
				"bandStepParams": map[string]any{"anchorBandLowerThb": int64(42), "bandWidthThb": int64(0), "stepBasisPoints": int64(70),
					"roundToThb": int64(5)}}),
			round("fa_cjsf_legacy", nil),
		},
	})

	var model *string
	var anchor, width, roundTo *float64
	var bp *int32
	if err := h.pool.QueryRow(h.ctx, `SELECT fuel_pricing_model, fuel_pricing_anchor_lower_thb::float8, fuel_pricing_band_width_thb::float8,
		fuel_pricing_step_basis_points, fuel_pricing_round_to_thb::float8 FROM customers WHERE legacy_doc_id = 'cust_cjsf'`).
		Scan(&model, &anchor, &width, &bp, &roundTo); err != nil {
		t.Fatal(err)
	}
	if model == nil || *model != "base_band_step" || *anchor != 42 || *width != 2 || *bp != 70 || *roundTo != 5 {
		t.Fatalf("customers.fuel_pricing_*: %v %v %v %v %v", model, anchor, width, bp, roundTo)
	}
	for doc, want := range map[string]string{"rate_cjsf_base": "base", "rate_spx_a": "base", "rate_spx_b": "final"} {
		if got := h.scalar(`SELECT price_basis FROM customer_rate_entries WHERE legacy_doc_id = $1`, doc); got != want {
			t.Errorf("%s: price_basis %v, want %s", doc, got, want)
		}
	}
	type roundRow struct {
		model                  *string
		step, bp               *int32
		anchor, width, roundTo *float64
	}
	readRound := func(doc string) roundRow {
		var r roundRow
		if err := h.pool.QueryRow(h.ctx, `SELECT pricing_model, band_step, band_step_basis_points, band_step_anchor_lower_thb::float8,
			band_step_width_thb::float8, band_step_round_to_thb::float8 FROM customer_fuel_rate_adjustments WHERE legacy_doc_id = $1`, doc).
			Scan(&r.model, &r.step, &r.bp, &r.anchor, &r.width, &r.roundTo); err != nil {
			t.Fatalf("%s: %v", doc, err)
		}
		return r
	}
	if r := readRound("fa_cjsf_step"); r.model == nil || *r.model != "base_band_step" || r.step == nil || *r.step != 1 ||
		r.bp == nil || *r.bp != 70 || *r.anchor != 42 || *r.width != 2 || *r.roundTo != 5 {
		t.Errorf("band-step round: %+v", r)
	}
	if r := readRound("fa_cjsf_step_broken"); r.model == nil || *r.model != "base_band_step" || r.step != nil || r.anchor != nil {
		t.Errorf("a broken band-step round keeps its model with no step or terms: %+v", r)
	}
	if r := readRound("fa_cjsf_legacy"); r.model != nil || r.step != nil || r.anchor != nil {
		t.Errorf("a legacy round carries no band-step columns: %+v", r)
	}
	if n := h.scalar(`SELECT count(*) FROM etl.quarantine WHERE doc_path = 'customer_fuel_rate_adjustments/fa_cjsf_step_broken'
		AND field IN ('bandStep', 'bandStepParams')`); n != int64(2) {
		t.Errorf("findings of the broken round: %v, want bandStep and bandStepParams", n)
	}

	// Switching the customer back to legacy pricing clears the opt-in; broken terms load as legacy with a finding.
	load(map[string][]dump.Doc{"customers": {with(cjsf, map[string]any{"fuelPricing": map[string]any{"model": "base_band_step",
		"anchorBandLowerThb": int64(42), "bandWidthThb": int64(2), "stepBasisPoints": 0.7, "roundToThb": int64(5)}})}})
	if got := h.scalar(`SELECT fuel_pricing_model IS NULL AND fuel_pricing_step_basis_points IS NULL FROM customers
		WHERE legacy_doc_id = 'cust_cjsf'`); got != true {
		t.Errorf("broken fuelPricing: the opt-in must load as legacy pricing")
	}
}
