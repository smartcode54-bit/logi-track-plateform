//go:build integration

// Integration tests of the P&L port (ADR 0031): the settings (create, list, void; announcement rows) and the source
// reads of GET /v1/pnl/sources, against PostgreSQL 18 with the full goose chain. Every call runs as logitrack_app
// through db.WithPrincipal, so RLS decides. Fixture: own fleet O with a truck, a hub and SOC pair with their
// distances, a delivered priced trip and its task, a standby, a fuel fill, a PM bill and an insurance renewal; carrier
// A working for O with a truck; independent carrier C with a truck.
package pnl_test

import (
	"context"
	"errors"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db/pgtest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/migrate/migratetest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/pnl"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/migrations"
)

func TestMain(m *testing.M) { os.Exit(pgtest.Main(m)) }

type world struct {
	t                   *testing.T
	pool                *pgxpool.Pool
	etl                 *pgx.Conn
	svc                 *pnl.Service
	O, A, C, user       uuid.UUID
	truckO, truckA      uuid.UUID
	truckC, trip, stand uuid.UUID
}

func (w *world) id(sql string, args ...any) uuid.UUID {
	w.t.Helper()
	var id uuid.UUID
	if err := w.etl.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		w.t.Fatalf("%v\n%s", err, sql)
	}
	return id
}

func (w *world) exec(sql string, args ...any) {
	w.t.Helper()
	if _, err := w.etl.Exec(context.Background(), sql, args...); err != nil {
		w.t.Fatalf("%v\n%s", err, sql)
	}
}

func newWorld(t *testing.T) *world {
	t.Helper()
	ctx := context.Background()
	d := pgtest.NewDatabase(t)
	if _, err := migratetest.Runner(t, d, migrations.FS).Up(ctx); err != nil {
		t.Fatal(err)
	}
	w := &world{t: t, pool: d.Pool(t, db.RoleApp)}
	var err error
	if w.etl, err = pgx.Connect(ctx, d.URL(db.RoleETL)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.etl.Close(context.Background()) })
	w.exec(`SELECT set_config('app.bypass_tenant', 'on', false)`)
	if w.svc, err = pnl.New(pnl.Deps{Pool: w.pool, Now: func() time.Time { return time.Date(2026, 11, 30, 3, 0, 0, 0, time.UTC) }}); err != nil {
		t.Fatal(err)
	}

	w.O = w.id(`INSERT INTO tenants (kind, name_th) VALUES ('own_fleet', 'กองรถ') RETURNING id`)
	w.A = w.id(`INSERT INTO tenants (kind, name_th, legal_type, contractor_tenant_id) VALUES ('carrier', 'เอ', 'company', $1) RETURNING id`, w.O)
	w.C = w.id(`INSERT INTO tenants (kind, name_th, legal_type) VALUES ('carrier', 'ซี', 'company') RETURNING id`)
	w.user = w.id(`INSERT INTO users (email, display_name) VALUES ('owner@example.test', 'Owner') RETURNING id`)
	truck := func(tenant uuid.UUID, plate string) uuid.UUID {
		return w.id(`INSERT INTO trucks (tenant_id, tenant_source, ownership_type, license_plate, province, status, brand, model,
			year, color, type_raw, vehicle_class, insurance_premium_thb) VALUES ($1, 'self', 'own', $2, 'กรุงเทพมหานคร', 'insurance_claim',
			'Isuzu', 'FRR', 2022, 'ขาว', '6 Wheels', '6WH', 18000) RETURNING id`, tenant, plate)
	}
	w.truckO, w.truckA, w.truckC = truck(w.O, "70-0001"), truck(w.A, "70-0002"), truck(w.C, "70-0003")
	hub := w.id(`INSERT INTO hubs (source_id, name_th, name_en, network) VALUES ('HUBA', 'ฮับเอ', 'Hub A', 'SPX') RETURNING id`)
	w.exec(`INSERT INTO hubs (source_id, name_th, network, station_type) VALUES ('SOCE', 'บัวโรย', 'SPX', 'SOC')`)
	for _, dir := range []struct {
		d  string
		km float64
	}{{"hub_to_soc", 30}, {"soc_to_hub", 32}} {
		w.exec(`INSERT INTO hub_soc_distances (hub_id, soc_key, direction, network, distance_m, distance_km, duration_s, duration_min,
			hub_lat, hub_lng, soc_lat, soc_lng) VALUES ($1, 'SOCE', $2, 'SPX', $3::int * 1000, $3, 1800, 30, 13.7, 100.5, 13.8, 100.7)`,
			hub, dir.d, dir.km)
	}
	driver := w.id(`INSERT INTO drivers (tenant_id, tenant_source, first_name, last_name, full_name_th, mobile, email, id_card,
		truck_license_id) VALUES ($1, 'self', 'Somchai', 'Jaidee', 'สมชาย ใจดี', '0812345678', 's@example.test', '1234567890123',
		'AB123456') RETURNING id`, w.O)
	helper := w.id(`INSERT INTO drivers (tenant_id, tenant_source, first_name, last_name, mobile, email, id_card, truck_license_id)
		VALUES ($1, 'self', 'Somsri', 'Meesuk', '0812345679', 'h@example.test', '1234567890124', 'AB123457') RETURNING id`, w.O)
	cust := w.id(`INSERT INTO customers (code, name) VALUES ('CJSF', 'CJ Super Fresh') RETURNING id`)
	party := w.id(`INSERT INTO billing_parties (kind, customer_id, billing_date_basis) VALUES ('customer', $1, 'plan') RETURNING id`, cust)
	checkIn := time.Date(2026, 11, 10, 1, 30, 0, 0, time.UTC)
	task := w.id(`INSERT INTO tasks (tenant_id, tenant_source, task_type, status, plan_at, source_hub_raw, destination_raw,
		billing_party_id, truck_type, job_category, driver_id, helper_driver_id, truck_id, check_in_at)
		VALUES ($1, 'form', 'line_haul', 'completed', $2, 'HUBA - Hub A', 'SOCE - บัวโรย', $3, '6WH', 'PRIMARY', $4, $5, $6, $7)
		RETURNING id`, w.O, checkIn.Add(-time.Hour), party, driver, helper, w.truckO, checkIn)
	w.trip = w.id(`INSERT INTO trip_records (tenant_id, tenant_source, trip_no, status, job_type, task_id, truck_id, driver_id,
		destination_raw, created_at, delivered_at) VALUES ($1, 'task', 'TRIP-1', 'delivered', 'line_haul', $2, $3, $4, 'SOCE', $5, $6)
		RETURNING id`, w.O, task, w.truckO, driver, checkIn.Add(30*time.Minute), checkIn.Add(4*time.Hour))
	w.exec(`INSERT INTO trip_billing_snapshots (trip_id, tenant_id, estimate_thb, lookup_hub_code, lookup_destination_code,
		computed_by) VALUES ($1, $2, 1500, 'HUBA', 'SOCE', 'scheduler')`, w.trip, w.O)
	w.stand = w.id(`INSERT INTO standby_records (tenant_id, tenant_source, task_id, driver_id, truck_id, started_at, ended_at,
		billing_estimate_thb, created_at) VALUES ($1, 'task', $2, $3, $4, $5, $6, 800, $5) RETURNING id`,
		w.O, task, driver, w.truckO, checkIn.Add(6*time.Hour), checkIn.Add(9*time.Hour))
	w.exec(`INSERT INTO vehicle_expenses (tenant_id, tenant_source, truck_id, truck_license_plate_snapshot, expense_type,
		expense_at, amount_thb, status, volume_liters, odometer_km) VALUES ($1, 'truck', $2, '70-0001', 'fuel', $3, 3000, 'approved', 100, 120000)`,
		w.O, w.truckO, checkIn.Add(-24*time.Hour))
	w.exec(`INSERT INTO vehicle_expenses (tenant_id, tenant_source, truck_id, expense_type, category, expense_at, amount_thb, status)
		VALUES ($1, 'truck', $2, 'other', 'toll', $3, 60, 'pending')`, w.O, w.truckO, checkIn)
	w.exec(`INSERT INTO maintenance_records (tenant_id, truck_id, maintenance_type, service_type, start_date, end_date, status,
		cost_labor_thb, cost_parts_thb, payment_method) VALUES ($1, $2, 'PM', 'oil', '2026-11-03', '2026-11-04', 'completed', 500, 700, 'cash')`,
		w.O, w.truckO)
	w.exec(`INSERT INTO transactions (tenant_id, tenant_source, tx_type, amount_thb, tx_date, truck_id)
		VALUES ($1, 'truck', 'insurance', 24000, '2026-03-15', $2)`, w.O, w.truckO)
	return w
}

// admin is a tenant_admin of tenant (O reaches its carrier A).
func (w *world) admin(tenant uuid.UUID) *authz.Principal {
	p := &authz.Principal{UserID: w.user, TenantID: &tenant, TenantRole: authz.TenantAdmin, Steward: tenant == w.O}
	if tenant == w.O {
		p.SubtenantIDs = []uuid.UUID{w.A}
	}
	return p
}

func status(t *testing.T, err error) (int, string) {
	t.Helper()
	var he *httpx.Error
	if !errors.As(err, &he) {
		t.Fatalf("not an httpx error: %v", err)
	}
	return he.Status, he.Code
}

func f(v float64) *float64 { return &v }
func s(v string) *string   { return &v }

func TestSettings(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	o := w.admin(w.O)

	r, err := w.svc.CreateRate(ctx, o, pnl.RateInput{Kind: "driver_trip", AmountThb: f(250), EffectiveFrom: "2026-11-01", Note: s(" owner ")})
	if err != nil {
		t.Fatal(err)
	}
	if r.EffectiveFrom != "2026-11-01" || r.AmountThb != 250 || r.Note == nil || *r.Note != "owner" || r.CreatedByName == nil ||
		*r.CreatedByName != "Owner" || r.Voided {
		t.Errorf("created %+v", r)
	}
	for _, bad := range []pnl.RateInput{
		{Kind: "fuel_km", AmountThb: f(1), EffectiveFrom: "2026-11-01"},
		{Kind: "driver_trip", AmountThb: f(-1), EffectiveFrom: "2026-11-01"},
		{Kind: "driver_trip", AmountThb: f(1.005), EffectiveFrom: "2026-11-01"},
		{Kind: "driver_trip", AmountThb: f(1), EffectiveFrom: "2026-02-30"},
		{Kind: "driver_trip", EffectiveFrom: "2026-11-01"},
	} {
		if _, err := w.svc.CreateRate(ctx, o, bad); err == nil {
			t.Errorf("%+v accepted", bad)
		} else if st, _ := status(t, err); st != http.StatusUnprocessableEntity {
			t.Errorf("%+v: %d", bad, st)
		}
	}
	// A carrier admin reaches neither the own fleet's rows nor their void.
	if list, err := w.svc.ListRates(ctx, w.admin(w.A)); err != nil || len(list) != 0 {
		t.Errorf("carrier list %v %v", list, err)
	}
	if _, err := w.svc.VoidRate(ctx, w.admin(w.A), r.ID, pnl.VoidInput{Reason: "x"}); err == nil {
		t.Error("a carrier voided the own fleet's rate")
	} else if st, _ := status(t, err); st != http.StatusNotFound {
		t.Errorf("carrier void: %d", st)
	}
	if _, err := w.svc.VoidRate(ctx, o, r.ID, pnl.VoidInput{Reason: " "}); err == nil {
		t.Error("a void without a reason")
	}
	v, err := w.svc.VoidRate(ctx, o, r.ID, pnl.VoidInput{Reason: "typo"})
	if err != nil || !v.Voided || v.VoidedAt == nil || v.VoidedBy == nil || *v.VoidedBy != w.user || *v.VoidedReason != "typo" {
		t.Fatalf("void %+v %v", v, err)
	}
	if _, err := w.svc.VoidRate(ctx, o, r.ID, pnl.VoidInput{Reason: "again"}); err == nil {
		t.Error("voided twice")
	} else if st, code := status(t, err); st != http.StatusConflict || code != pnl.CodeAnnouncementImmutable {
		t.Errorf("second void: %d %s", st, code)
	}
	if list, err := w.svc.ListRates(ctx, o); err != nil || len(list) != 1 || !list[0].Voided {
		t.Errorf("list after void %+v %v", list, err)
	}

	// Fixed costs: a new item, a version of it, the per-truck rules and a truck outside the reach.
	item, err := w.svc.CreateFixedCost(ctx, o, pnl.FixedCostInput{Name: s("ค่างวดรถ"), Category: "installment", Scope: "truck",
		TruckID: &w.truckO, Frequency: "monthly", AmountThb: f(20000), EffectiveFromMonth: "2026-01", EffectiveToMonth: s("2027-12")})
	if err != nil {
		t.Fatal(err)
	}
	if item.ItemID == "" || item.TruckPlate == nil || *item.TruckPlate != "70-0001" || item.EffectiveToMonth == nil {
		t.Errorf("item %+v", item)
	}
	stop, err := w.svc.CreateFixedCost(ctx, o, pnl.FixedCostInput{ItemID: &item.ItemID, Name: s("ค่างวดรถ"), Category: "installment",
		Scope: "truck", TruckID: &w.truckO, Frequency: "monthly", AmountThb: f(0), EffectiveFromMonth: "2026-06", IsStop: true})
	if err != nil || stop.ItemID != item.ItemID || !stop.IsStop {
		t.Fatalf("stop %+v %v", stop, err)
	}
	carrierTruck, err := w.svc.CreateFixedCost(ctx, o, pnl.FixedCostInput{Name: s("GPS"), Category: "gps", Scope: "truck",
		TruckID: &w.truckA, Frequency: "monthly", AmountThb: f(300), EffectiveFromMonth: "2026-01"})
	if err != nil || carrierTruck.TruckID == nil {
		t.Errorf("a truck of a carrier in reach: %+v %v", carrierTruck, err)
	}
	for name, bad := range map[string]pnl.FixedCostInput{
		"unknown item": {ItemID: s("nope"), Name: s("x"), Category: "gps", Scope: "company", Frequency: "monthly", AmountThb: f(1),
			EffectiveFromMonth: "2026-01"},
		"truck out of reach": {Name: s("x"), Category: "gps", Scope: "truck", TruckID: &w.truckC, Frequency: "monthly",
			AmountThb: f(1), EffectiveFromMonth: "2026-01"},
		"per-truck category for the company": {Name: s("ภาษีรถ"), Category: "vehicle_tax", Scope: "company", Frequency: "yearly",
			AmountThb: f(3000), EffectiveFromMonth: "2026-01"},
		"custom without a name": {Name: s("x"), Category: "custom", Scope: "company", Frequency: "monthly", AmountThb: f(1),
			EffectiveFromMonth: "2026-01"},
		"end before start": {Name: s("x"), Category: "gps", Scope: "company", Frequency: "monthly", AmountThb: f(1),
			EffectiveFromMonth: "2026-05", EffectiveToMonth: s("2026-04")},
		"stop with an end": {Name: s("x"), Category: "gps", Scope: "company", Frequency: "monthly", AmountThb: f(1),
			EffectiveFromMonth: "2026-05", EffectiveToMonth: s("2026-06"), IsStop: true},
		"bad month": {Name: s("x"), Category: "gps", Scope: "company", Frequency: "monthly", AmountThb: f(1), EffectiveFromMonth: "2026-13"},
	} {
		if _, err := w.svc.CreateFixedCost(ctx, o, bad); err == nil {
			t.Errorf("%s accepted", name)
		} else if st, _ := status(t, err); st != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d", name, st)
		}
	}
	if _, err := w.svc.VoidFixedCost(ctx, o, stop.ID, pnl.VoidInput{Reason: "wrong month"}); err != nil {
		t.Fatal(err)
	}
	list, err := w.svc.ListFixedCosts(ctx, o)
	if err != nil || len(list) != 3 {
		t.Fatalf("fixed costs %+v %v", list, err)
	}

	// The rows are announcements for the app login too: no edit, no delete.
	err = db.WithPrincipal(ctx, w.pool, o, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE pnl_rates SET amount_thb = 1 WHERE id = $1`, r.ID)
		return err
	})
	if err == nil {
		t.Error("a rate was edited")
	}
	err = db.WithPrincipal(ctx, w.pool, o, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `DELETE FROM pnl_fixed_costs WHERE id = $1`, item.ID)
		return err
	})
	if err == nil {
		t.Error("a fixed cost was deleted")
	}
}

func TestSources(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	o := w.admin(w.O)
	if _, err := w.svc.CreateRate(ctx, o, pnl.RateInput{Kind: "driver_trip", AmountThb: f(250), EffectiveFrom: "2026-01-01"}); err != nil {
		t.Fatal(err)
	}
	for _, bad := range [][2]string{{"2026-11", "2026-10"}, {"2025-11", "2026-11"}, {"2026-11", ""}, {"2026-1", "2026-11"}} {
		if _, err := w.svc.Sources(ctx, o, bad[0], bad[1]); err == nil {
			t.Errorf("%v accepted", bad)
		}
	}
	out, err := w.svc.Sources(ctx, o, "2026-11", "2026-11")
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Trips) != 1 {
		t.Fatalf("trips %+v", out.Trips)
	}
	tr := out.Trips[0]
	if tr.ID != w.trip || tr.Status != "delivered" || tr.OriginCode != "HUBA" || len(tr.DestinationCodes) != 1 ||
		tr.DestinationCodes[0] != "SOCE" || tr.RevenueThb == nil || *tr.RevenueThb != 1500 || tr.CheckInAt == nil || !tr.HasTask ||
		tr.IsMultiDrop || len(tr.HelperDriverIDs) != 1 || tr.DriverName != "สมชาย ใจดี" || tr.CustomerName != "CJ Super Fresh" ||
		tr.VehicleClass == nil || *tr.VehicleClass != "6WH" || tr.JobCategory == nil || *tr.JobCategory != "PRIMARY" {
		t.Errorf("trip %+v", tr)
	}
	if len(out.PlanBasisCustomerIDs) != 1 || tr.CustomerID == nil || out.PlanBasisCustomerIDs[0] != *tr.CustomerID {
		t.Errorf("plan basis %v, trip party %v", out.PlanBasisCustomerIDs, tr.CustomerID)
	}
	if len(out.Standbys) != 1 || out.Standbys[0].ID != w.stand || out.Standbys[0].TaskRoute == nil ||
		out.Standbys[0].TaskRoute.OriginCode != "HUBA" || *out.Standbys[0].RevenueThb != 800 {
		t.Errorf("standby %+v", out.Standbys)
	}
	if len(out.HelperTasks) != 1 || len(out.HelperTasks[0].HelperDriverIDs) != 1 {
		t.Errorf("helper tasks %+v", out.HelperTasks)
	}
	// The carrier's truck is in reach and counts as a subcontractor truck; the independent carrier's is not in reach.
	trucks := map[uuid.UUID]pnl.TruckSource{}
	for _, x := range out.Trucks {
		trucks[x.ID] = x
	}
	if len(trucks) != 2 || trucks[w.truckO].SubcontractorID != nil || trucks[w.truckA].SubcontractorID == nil ||
		*trucks[w.truckA].SubcontractorID != w.A || trucks[w.truckO].TruckStatus != "insurance-claim" {
		t.Errorf("trucks %+v", out.Trucks)
	}
	if len(out.Distances) != 2 || out.HubLabels["HUBA"] != "ฮับเอ" || out.HubLabels["SOCE"] != "บัวโรย" {
		t.Errorf("distances %+v labels %v", out.Distances, out.HubLabels)
	}
	if len(out.FuelRows) != 1 || out.FuelRows[0].Odometer == nil || *out.FuelRows[0].Odometer != 120000 || len(out.OtherExpenses) != 1 ||
		out.OtherExpenses[0].Category == nil || *out.OtherExpenses[0].Category != "toll" {
		t.Errorf("expenses %+v %+v", out.FuelRows, out.OtherExpenses)
	}
	if len(out.Maintenance) != 1 || out.Maintenance[0].AmountThb != 1200 || out.Maintenance[0].EndDate == nil ||
		*out.Maintenance[0].EndDate != "2026-11-04" || out.Maintenance[0].Type != "PM" {
		t.Errorf("maintenance %+v", out.Maintenance)
	}
	if len(out.Renewals) != 1 || out.Renewals[0].Date != "2026-03-15" || out.Renewals[0].Type != "insurance" {
		t.Errorf("renewals %+v", out.Renewals)
	}
	if len(out.Rates) != 1 || len(out.FixedCosts) != 0 {
		t.Errorf("settings %+v %+v", out.Rates, out.FixedCosts)
	}
	// A carrier admin sees its own truck only and no own-fleet trip.
	ca, err := w.svc.Sources(ctx, w.admin(w.A), "2026-11", "2026-11")
	if err != nil || len(ca.Trips) != 0 || len(ca.Trucks) != 1 || ca.Trucks[0].SubcontractorID != nil || len(ca.Rates) != 0 {
		t.Errorf("carrier sources %+v %v", ca, err)
	}
}
