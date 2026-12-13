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
