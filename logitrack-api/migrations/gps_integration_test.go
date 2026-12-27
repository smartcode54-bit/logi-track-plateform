//go:build integration

package migrations_test

import (
	"context"
	"testing"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db/pgtest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/migrate/migratetest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/migrations"
)

// Exercise populated upgrades and reversals, including a write to a new day
// after the migration. A schema-only round trip would miss silent RLS data loss.
func TestGPSMigration(t *testing.T) {
	ctx := context.Background()
	d := pgtest.NewDatabase(t)
	r := migratetest.Runner(t, d, migrations.FS)
	if _, err := r.UpTo(ctx, 33); err != nil {
		t.Fatal(err)
	}
	etl := connect(t, d, db.RoleETL)
	tenant := scalar[string](t, etl, `INSERT INTO tenants(kind, name_th) VALUES ('own_fleet','GPS') RETURNING id::text`)
	device := scalar[string](t, etl, `INSERT INTO gps_devices(tenant_id, imei) VALUES ($1,'490154203237518') RETURNING id::text`, tenant)
	const insert = `INSERT INTO gps_tracks(tenant_id,device_id,track_key,bangkok_date,first_at,last_at,point_count,mode,points)
		VALUES ($1,$2,'490154203237518_' || $3::text, bkk_date(to_timestamp($4)), to_timestamp($4), to_timestamp($4),
		        1,'moving',('[[' || $3::text || ',13.7,100.5,42,180,null,16]]')::json) ON CONFLICT DO NOTHING`
	exec(t, etl, insert, tenant, device, "1796000000", 1796000000)
	id := scalar[string](t, etl, `SELECT id::text FROM gps_tracks`)
	if _, err := r.UpTo(ctx, 36); err != nil {
		t.Fatal(err)
	}
	app := connect(t, d, db.RoleApp, "app.tenant_id", tenant, "app.role", "tenant_admin")
	if scalar[bool](t, app, `SELECT EXISTS (SELECT FROM pg_extension WHERE extname='timescaledb')`) {
		if !scalar[bool](t, app, `SELECT EXISTS (SELECT FROM timescaledb_information.hypertables
			WHERE hypertable_schema='public' AND hypertable_name='gps_tracks')`) {
			t.Fatal("missing GPS hypertable")
		}
		for _, role := range []string{db.RoleApp, db.RoleReadonly, db.RoleETL} {
			if scalar[bool](t, app, `SELECT has_schema_privilege($1,'gps_chunks','USAGE')`, role) {
				t.Fatalf("%s may read chunks directly", role)
			}
		}
	}
	exec(t, app, insert, tenant, device, "1796000000", 1796000000)
	exec(t, app, insert, tenant, device, "1797000000", 1797000000)
	wantSQLState(t, app, "23514", "gps_tracks_key_time", insert, tenant, device, "1797000000", 1798000000)
	check := func() {
		t.Helper()
		if scalar[int](t, app, `SELECT count(*) FROM gps_tracks`) != 2 ||
			!scalar[bool](t, app, `SELECT points::jsonb = '[[1796000000,13.7,100.5,42,180,null,16]]'::jsonb FROM gps_tracks WHERE id=$1`, id) {
			t.Fatal("GPS identities, points or retry semantics changed")
		}
		if scalar[int](t, connect(t, d, db.RoleReadonly), `SELECT count(*) FROM gps_tracks`) != 0 {
			t.Fatal("history visible without tenant context")
		}
	}
	check()
	if _, err := r.DownTo(ctx, 33); err != nil {
		t.Fatal(err)
	}
	check()
}

func TestCartrackUpgrade(t *testing.T) {
	ctx := context.Background()
	d := pgtest.NewDatabase(t)
	r := migratetest.Runner(t, d, migrations.FS)
	if _, err := r.UpTo(ctx, 36); err != nil {
		t.Fatal(err)
	}
	etl := connect(t, d, db.RoleETL)
	tenant := scalar[string](t, etl, `INSERT INTO tenants(kind,name_th) VALUES ('own_fleet','GPS') RETURNING id::text`)
	exec(t, etl, `INSERT INTO trucks (tenant_id,tenant_source,license_plate,province,status,brand,model,year,color,type_raw,vehicle_class,gps_vehicle_id)
		VALUES ($1,'self','A-1001','Bangkok','active','ISUZU','FRR',2020,'white','6 Wheels','6WH','  001001 ')`, tenant)
	if _, err := r.UpTo(ctx, 37); err != nil {
		t.Fatal(err)
	}
	if !scalar[bool](t, etl, `SELECT gps_vehicle_id='001001' AND cartrack_bound_at IS NULL FROM trucks`) {
		t.Fatal("existing mapping not normalized or given a new binding time")
	}
	exec(t, etl, `UPDATE trucks SET gps_vehicle_id=' 001002 '`)
	if !scalar[bool](t, etl, `SELECT gps_vehicle_id='001002' AND cartrack_bound_at IS NOT NULL FROM trucks`) {
		t.Fatal("reassignment did not set a cutoff")
	}
	if scalar[bool](t, etl, `SELECT EXISTS (SELECT FROM pg_extension WHERE extname='timescaledb')`) {
		if !scalar[bool](t, etl, `SELECT EXISTS (SELECT FROM timescaledb_information.hypertables
			WHERE hypertable_schema='public' AND hypertable_name='cartrack_fixes')`) {
			t.Fatal("missing Cartrack hypertable")
		}
	}
	if _, err := r.DownTo(ctx, 36); err != nil {
		t.Fatal(err)
	}
	if got := scalar[string](t, etl, `SELECT gps_vehicle_id FROM trucks`); got != "001002" {
		t.Fatal("rollback lost truck binding")
	}
}

// 0038 turns every stored point into a gps_fixes row (the first batch keeps a repeated second), reads them only through
// gps_truck_fixes() with the G-tenant predicate (no RLS on a columnstore), and Down rebuilds batches with every point.
func TestGPSFixesMigration(t *testing.T) {
	ctx := context.Background()
	d := pgtest.NewDatabase(t)
	r := migratetest.Runner(t, d, migrations.FS)
	if _, err := r.UpTo(ctx, 37); err != nil {
		t.Fatal(err)
	}
	etl := connect(t, d, db.RoleETL)
	tenantA := scalar[string](t, etl, `INSERT INTO tenants(kind, name_th) VALUES ('own_fleet','A') RETURNING id::text`)
	tenantB := scalar[string](t, etl, `INSERT INTO tenants(kind, name_th, legal_type, contractor_tenant_id) VALUES ('carrier','B','company',$1) RETURNING id::text`, tenantA)
	const quarantine = "00000000-0000-7000-8000-00000000000f"
	truck := func(tenant, plate string) string {
		return scalar[string](t, etl, `INSERT INTO trucks (tenant_id,tenant_source,license_plate,province,status,brand,model,year,color,type_raw,vehicle_class)
			VALUES ($1,'self',$2,'Bangkok','active','ISUZU','FRR',2020,'white','6 Wheels','6WH') RETURNING id::text`, tenant, plate)
	}
	truckA, truckB := truck(tenantA, "A-1"), truck(tenantB, "B-1")
	deviceA := scalar[string](t, etl, `INSERT INTO gps_devices(tenant_id, imei) VALUES ($1,'490154203237518') RETURNING id::text`, tenantA)
	deviceB := scalar[string](t, etl, `INSERT INTO gps_devices(tenant_id, imei) VALUES ($1,'356938035643809') RETURNING id::text`, tenantB)
	batch := func(tenant, device, imei, truck string, first, last int64, points string) {
		exec(t, etl, `INSERT INTO gps_tracks(tenant_id,device_id,track_key,truck_id,bangkok_date,first_at,last_at,point_count,mode,points)
			VALUES ($1,$2,$3 || '_' || $5::bigint,$4,bkk_date(to_timestamp($5::bigint)),to_timestamp($5::bigint),to_timestamp($6::bigint),
			        json_array_length($7::json),'moving',$7::json)`, tenant, device, imei, truck, first, last, points)
	}
	batch(tenantA, deviceA, "490154203237518", truckA, 1796000000, 1796000002,
		`[[1796000000,13.7,100.5,42,180,null,16],[1796000002,13.7000001,100.5,43.25,359.99,1000,300]]`)
	batch(tenantA, deviceA, "490154203237518", truckA, 1796000002, 1796000004, `[[1796000002,14,101,0,0,-1,-1],[1796000004,13.7,100.5,0,0,-1,-1]]`)
	batch(tenantB, deviceB, "356938035643809", truckB, 1796000000, 1796000000, `[[1796000000,13.8,100.6,10,90,0.9,9]]`)

	if _, err := r.UpTo(ctx, 38); err != nil {
		t.Fatal(err)
	}
	if got := scalar[string](t, etl, `SELECT string_agg(format('%s %s %s %s %s %s', extract(epoch FROM recorded_at)::bigint, lat_e7,
			speed_dkmh, heading_ddeg, coalesce(hdop_x10::text, '-'), coalesce(sats::text, '-')), ';' ORDER BY recorded_at)
		FROM gps_fixes WHERE device_id = $1`, deviceA); got != "1796000000 137000000 420 1800 - 16;1796000002 137000001 433 3600 9999 255;1796000004 137000000 0 0 - -" {
		t.Fatalf("migrated points: %s", got)
	}
	if !scalar[bool](t, etl, `SELECT to_regclass('gps_tracks') IS NULL AND NOT relrowsecurity FROM pg_class WHERE oid = 'gps_fixes'::regclass`) {
		t.Fatal("gps_tracks kept or gps_fixes under RLS")
	}
	if scalar[bool](t, etl, `SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb')`) {
		if !scalar[bool](t, etl, `SELECT EXISTS (SELECT FROM timescaledb_information.hypertables
			WHERE hypertable_schema = 'public' AND hypertable_name = 'gps_fixes')`) {
			t.Fatal("missing gps_fixes hypertable")
		}
		if scalar[string](t, etl, `SELECT current_setting('timescaledb.license')`) == "timescale" &&
			!scalar[bool](t, etl, `SELECT EXISTS (SELECT FROM timescaledb_information.jobs WHERE hypertable_name = 'gps_fixes'
				AND proc_name = 'policy_compression' AND config->>'compress_after' = '3 days')`) {
			t.Fatal("missing the 3-day columnstore policy")
		}
	}
	// A fix stamped with the quarantine tenant on truck A: nobody but the bypass reads it.
	exec(t, etl, `INSERT INTO gps_fixes (device_id, recorded_at, tenant_id, truck_id, lat_e7, lng_e7, speed_dkmh, heading_ddeg)
		VALUES ($1, to_timestamp(1796000010), $2, $3, 0, 0, 0, 0)`, deviceB, quarantine, truckA)

	// The gate equals G-tenant RLS: whoever sees a device row sees its truck's fixes, nobody else.
	day := `SELECT count(*) FROM gps_truck_fixes($1, '-infinity', 'infinity')`
	for _, c := range []struct {
		name       string
		gucs       []string
		fixA, fixB int
		devA, devB bool
	}{
		{"staff A", []string{"app.tenant_id", tenantA, "app.role", "operator"}, 3, 0, true, false},
		{"staff A reaching carrier B", []string{"app.tenant_id", tenantA, "app.role", "manager", "app.subtenant_ids", tenantB}, 3, 1, true, true},
		{"staff B", []string{"app.tenant_id", tenantB, "app.role", "tenant_admin"}, 0, 1, false, true},
		{"driver A", []string{"app.tenant_id", tenantA, "app.role", "driver"}, 0, 0, false, false},
		{"customer scope of A", []string{"app.tenant_id", tenantA, "app.role", "customer", "app.customer_ids", tenantA}, 0, 0, false, false},
		{"staff of the quarantine tenant", []string{"app.tenant_id", quarantine, "app.role", "operator"}, 0, 0, false, false},
		{"bypass", []string{"app.bypass_tenant", "on"}, 4, 1, true, true},
	} {
		app := connect(t, d, db.RoleApp, c.gucs...)
		if got := scalar[int](t, app, day, truckA); got != c.fixA {
			t.Errorf("%s: %d fixes of truck A, want %d", c.name, got, c.fixA)
		}
		if got := scalar[int](t, app, day, truckB); got != c.fixB {
			t.Errorf("%s: %d fixes of truck B, want %d", c.name, got, c.fixB)
		}
		devA := scalar[bool](t, app, `SELECT EXISTS (SELECT FROM gps_devices WHERE id = $1)`, deviceA)
		devB := scalar[bool](t, app, `SELECT EXISTS (SELECT FROM gps_devices WHERE id = $1)`, deviceB)
		if devA != c.devA || devB != c.devB {
			t.Errorf("%s: devices visible A=%t B=%t, the gate's expectation A=%t B=%t", c.name, devA, devB, c.devA, c.devB)
		}
	}
	app := connect(t, d, db.RoleApp, "app.bypass_tenant", "on")
	wantSQLState(t, app, "42501", "gps_fixes", `SELECT count(*) FROM gps_fixes`)
	wantSQLState(t, app, "42501", "gps_fixes", `UPDATE gps_fixes SET lat_e7 = 0`)
	wantSQLState(t, app, "42501", "gps_fixes", `DELETE FROM gps_fixes`)
	exec(t, app, `INSERT INTO gps_fixes (device_id, recorded_at, tenant_id, truck_id, lat_e7, lng_e7, speed_dkmh, heading_ddeg)
		VALUES ($1, to_timestamp(1796000000), $2, $3, 1, 1, 0, 0) ON CONFLICT DO NOTHING`, deviceA, tenantA, truckA)
	ro := connect(t, d, db.RoleReadonly)
	wantSQLState(t, ro, "42501", "gps_fixes", `SELECT count(*) FROM gps_fixes`)
	if got := scalar[int](t, ro, day, truckA); got != 0 {
		t.Errorf("readonly without the bypass read %d fixes", got)
	}
	if scalar[string](t, etl, `SELECT coalesce(current_setting('timescaledb.license', true), '')`) == "timescale" {
		// The policy job, as its owner: every chunk is older than 3 days. Late points still land there, once each.
		owner := connect(t, d, db.RoleMigrator)
		exec(t, owner, `CALL run_job($1)`, scalar[int](t, owner, `SELECT job_id FROM timescaledb_information.jobs WHERE hypertable_name = 'gps_fixes'`))
		if !scalar[bool](t, etl, `SELECT bool_and(is_compressed) FROM timescaledb_information.chunks WHERE hypertable_name = 'gps_fixes'`) {
			t.Fatal("the columnstore policy compressed nothing")
		}
		late := `INSERT INTO gps_fixes (device_id, recorded_at, tenant_id, truck_id, lat_e7, lng_e7, speed_dkmh, heading_ddeg)
			VALUES ($1, to_timestamp($2::bigint), $3, $4, 1, 1, 0, 0) ON CONFLICT DO NOTHING`
		exec(t, app, late, deviceA, 1796000000, tenantA, truckA)
		exec(t, app, late, deviceA, 1796001000, tenantA, truckA)
		if got := scalar[int](t, connect(t, d, db.RoleApp, "app.tenant_id", tenantA, "app.role", "operator"), day, truckA); got != 4 {
			t.Errorf("staff A reads %d fixes from the compressed chunks, want 4", got)
		}
	}
	want := scalar[int](t, etl, `SELECT count(*)::int FROM gps_fixes`)

	if _, err := r.DownTo(ctx, 37); err != nil {
		t.Fatal(err)
	}
	if got := scalar[int](t, etl, `SELECT sum(json_array_length(points))::int FROM gps_tracks`); got != want {
		t.Fatalf("Down kept %d points, want %d", got, want)
	}
	if !scalar[bool](t, etl, `SELECT points::jsonb = '[[1796000000,13.7,100.5,42,180,null,16],[1796000002,13.7000001,100.5,43.3,360,999.9,255],
			[1796000004,13.7,100.5,0,0,null,null]]'::jsonb FROM gps_tracks WHERE track_key = '490154203237518_1796000000' AND tenant_id = $1`, tenantA) {
		t.Fatal("Down rebuilt a different batch")
	}
	if _, err := r.UpTo(ctx, 38); err != nil {
		t.Fatal(err)
	}
	if got := scalar[int](t, etl, `SELECT count(*)::int FROM gps_fixes`); got != want {
		t.Fatalf("Up after Down: %d fixes, want %d", got, want)
	}
}
