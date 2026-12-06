//go:build integration

package etl

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/etl/dump"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db/pgtest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/migrate/migratetest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/migrations"
)

// The P&L settings of main (ADR 0031; 9 documents each in production, `etl status` reported them dropped) load into
// pnl_rates / pnl_fixed_costs (migration 0030): own-fleet announcement rows, the dates kept as Bangkok calendar values,
// the versions of one fixed-cost item sharing item_key, and a document outside the P&L vocabulary rejected.
func TestPnlSettingsLoad(t *testing.T) {
	d := pgtest.NewDatabase(t)
	ctx := context.Background()
	if _, err := migratetest.Runner(t, d, migrations.FS).Up(ctx); err != nil {
		t.Fatal(err)
	}
	pool := d.Pool(t, db.RoleETL)
	e, err := New(Config{Tx: func(ctx context.Context, fn func(pgx.Tx) error) error {
		return db.WithSystem(ctx, pool, nil, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `SELECT set_config('app.etl_load', 'on', true)`); err != nil {
				return err
			}
			return fn(tx)
		})
	}, OwnFleetTenantID: uuid.MustParse("01900000-0000-7000-8000-000000000001"), Bucket: "logitrack", Log: zerolog.Nop()})
	if err != nil {
		t.Fatal(err)
	}
	ut := time.Date(2026, 11, 20, 0, 0, 0, 0, time.UTC)
	created := time.Date(2026, 11, 16, 9, 0, 0, 0, time.UTC)
	doc := func(coll, id string, f map[string]any) dump.Doc {
		return dump.Doc{ID: id, Path: coll + "/" + id, UpdateTime: ut, Fields: f}
	}
	load := func() {
		t.Helper()
		dir := t.TempDir()
		w, err := dump.NewWriter(dir, ut.Add(time.Hour), "p", "")
		if err != nil {
			t.Fatal(err)
		}
		for coll, docs := range map[string][]dump.Doc{
			"trucks": {doc("trucks", "truck_1", map[string]any{"licensePlate": "70-1234", "province": "กรุงเทพมหานคร",
				"brand": "ISUZU", "model": "FRR", "color": "ขาว", "type": "6 Wheels", "year": int64(2020), "truckStatus": "active"})},
			"pnl_rates": {
				doc("pnl_rates", "r_trip", map[string]any{"kind": "driver_trip", "amountThb": int64(250), "effectiveFrom": "2026-10-01",
					"note": "owner rate", "voided": false, "createdBy": "uid_owner", "createdByName": "Samart", "createdAt": dump.Timestamp{Time: created}}),
				doc("pnl_rates", "r_voided", map[string]any{"kind": "helper_day", "amountThb": 400.5, "effectiveFrom": "2026-10-01",
					"voided": true, "voidedAt": dump.Timestamp{Time: created.Add(time.Hour)}, "voidedReason": "typo"}),
				doc("pnl_rates", "r_bad_kind", map[string]any{"kind": "fuel_km", "amountThb": int64(1), "effectiveFrom": "2026-10-01", "voided": false}),
			},
			"pnl_fixed_costs": {
				doc("pnl_fixed_costs", "f_inst", map[string]any{"itemId": "f_inst", "name": "ค่างวดรถ", "category": "installment",
					"scope": "truck", "truckId": "truck_1", "truckPlate": "70-1234", "frequency": "monthly", "amountThb": int64(20000),
					"effectiveFromMonth": "2026-01", "voided": false}),
				doc("pnl_fixed_costs", "f_inst_stop", map[string]any{"itemId": "f_inst", "name": "ค่างวดรถ", "category": "installment",
					"scope": "truck", "truckId": "truck_1", "frequency": "monthly", "amountThb": int64(0), "effectiveFromMonth": "2026-06",
					"isStop": true, "voided": false}),
				doc("pnl_fixed_costs", "f_audit", map[string]any{"itemId": "f_audit", "name": "ค่าสอบบัญชี", "category": "audit",
					"scope": "company", "frequency": "yearly", "amountThb": int64(24000), "effectiveFromMonth": "2026-01",
					"effectiveToMonth": "2026-12", "voided": false}),
				doc("pnl_fixed_costs", "f_custom", map[string]any{"itemId": "f_custom", "name": "ค่าล้างรถ", "category": "custom",
					"categoryLabel": "ล้างรถ", "scope": "company", "frequency": "monthly", "amountThb": int64(500),
					"effectiveFromMonth": "2026-03", "voided": false}),
				doc("pnl_fixed_costs", "f_lost_truck", map[string]any{"itemId": "f_lost_truck", "name": "พรบ.", "category": "cmi",
					"scope": "truck", "truckId": "truck_gone", "frequency": "yearly", "amountThb": int64(645), "effectiveFromMonth": "2026-01",
					"voided": false}),
				doc("pnl_fixed_costs", "f_tax_company", map[string]any{"itemId": "f_tax_company", "name": "ภาษีรถ", "category": "vehicle_tax",
					"scope": "company", "frequency": "yearly", "amountThb": int64(3000), "effectiveFromMonth": "2026-01", "voided": false}),
			},
		} {
			if err := w.WriteCollection(coll, false, docs); err != nil {
				t.Fatal(err)
			}
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		dd, err := dump.OpenDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := e.Load(ctx, dd, LoadOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	load()

	outcome := func(path string) string {
		t.Helper()
		var s string
		if err := pool.QueryRow(ctx, `SELECT status FROM etl.source_docs WHERE doc_path = $1`, path).Scan(&s); err != nil {
			t.Fatal(path, err)
		}
		return s
	}
	for path, want := range map[string]Outcome{
		"pnl_rates/r_trip": Loaded, "pnl_rates/r_voided": Loaded, "pnl_rates/r_bad_kind": Rejected,
		"pnl_fixed_costs/f_inst": Loaded, "pnl_fixed_costs/f_inst_stop": Loaded, "pnl_fixed_costs/f_audit": Loaded,
		"pnl_fixed_costs/f_custom": Loaded, "pnl_fixed_costs/f_lost_truck": Rejected, "pnl_fixed_costs/f_tax_company": Rejected,
	} {
		if got := outcome(path); got != string(want) {
			t.Errorf("%s: %s, want %s", path, got, want)
		}
	}

	var own uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM tenants WHERE kind = 'own_fleet'`).Scan(&own); err != nil {
		t.Fatal(err)
	}
	var (
		tenant                 uuid.UUID
		kind, day, src         string
		amount                 float64
		name, note             *string
		createdAt              time.Time
		voided, voidedHasStamp bool
	)
	if err := pool.QueryRow(ctx, `SELECT tenant_id, tenant_source, kind, amount_thb::float8, effective_from_date::text, note,
		created_by_name, created_at FROM pnl_rates WHERE legacy_doc_id = 'r_trip'`).
		Scan(&tenant, &src, &kind, &amount, &day, &note, &name, &createdAt); err != nil {
		t.Fatal(err)
	}
	if tenant != own || src != "form" || kind != "driver_trip" || amount != 250 || day != "2026-10-01" || note == nil ||
		*note != "owner rate" || name == nil || *name != "Samart" || !createdAt.Equal(created) {
		t.Errorf("r_trip: %v %s %s %v %s %v %v %v", tenant, src, kind, amount, day, note, name, createdAt)
	}
	if err := pool.QueryRow(ctx, `SELECT voided, voided_at IS NOT NULL FROM pnl_rates WHERE legacy_doc_id = 'r_voided'`).
		Scan(&voided, &voidedHasStamp); err != nil || !voided || !voidedHasStamp {
		t.Errorf("r_voided: voided %v stamped %v (%v)", voided, voidedHasStamp, err)
	}

	// The two versions of the installment share the item key and the truck; the yearly audit keeps its end month.
	rows, err := pool.Query(ctx, `SELECT legacy_doc_id, item_key, truck_id IS NOT NULL, coalesce(truck_plate_snapshot, ''),
		effective_from_month, coalesce(effective_to_month, ''), is_stop, coalesce(category_label, '')
		FROM pnl_fixed_costs ORDER BY legacy_doc_id`)
	if err != nil {
		t.Fatal(err)
	}
	type version struct {
		item, plate, from, to, label string
		truck, stop                  bool
	}
	got := map[string]version{}
	for rows.Next() {
		var id string
		var v version
		if err := rows.Scan(&id, &v.item, &v.truck, &v.plate, &v.from, &v.to, &v.stop, &v.label); err != nil {
			t.Fatal(err)
		}
		got[id] = v
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := map[string]version{
		"f_audit":     {item: "f_audit", from: "2026-01", to: "2026-12"},
		"f_custom":    {item: "f_custom", from: "2026-03", label: "ล้างรถ"},
		"f_inst":      {item: "f_inst", plate: "70-1234", from: "2026-01", truck: true},
		"f_inst_stop": {item: "f_inst", from: "2026-06", truck: true, stop: true},
	}
	if len(got) != len(want) {
		t.Errorf("fixed-cost rows %v", got)
	}
	for id, w := range want {
		if got[id] != w {
			t.Errorf("%s: %+v, want %+v", id, got[id], w)
		}
	}

	// A second load of the same documents changes nothing: the rows are announcements.
	load()
	var n int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM pnl_rates) + (SELECT count(*) FROM pnl_fixed_costs)`).Scan(&n); err != nil || n != 6 {
		t.Errorf("rows after a reload: %d (%v), want 6", n, err)
	}
}
