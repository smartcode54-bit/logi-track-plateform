//go:build integration

package etl

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/etl/dump"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db/pgtest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/migrate/migratetest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/migrations"
)

// Our GPS tracker on main (ADR 0033) loads into migration 0032 (ADR 0034): the device with its truck's tenant, the key
// document onto key_hash, the tracks as wire-order points (hdop/sats null when unknown), the tracker's lt_ marker onto
// the device (forward only); a key or track of a device that has not loaded is rejected and applied once it has, and a
// forced reload changes nothing.
func TestGPSTrackerLoad(t *testing.T) {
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
	const a, b, c = "490154203237518", "356938035643809", "352099001761481"
	for _, imei := range []string{a, b, c} {
		if !gps.ValidIMEI(imei) {
			t.Fatalf("%s is not a valid IMEI", imei)
		}
	}
	ut := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	t0 := time.Date(2026, 12, 1, 16, 59, 58, 0, time.UTC) // 23:59:58 Bangkok
	ts := func(t time.Time) dump.Timestamp { return dump.Timestamp{Time: t} }
	sum := sha256.Sum256([]byte("device-key"))
	keyHash := hex.EncodeToString(sum[:])
	doc := func(coll, id string, at time.Time, f map[string]any) dump.Doc {
		return dump.Doc{ID: id, Path: coll + "/" + id, UpdateTime: at, Fields: f}
	}
	device := func(imei string) dump.Doc {
		return doc("gps_devices", imei, ut, map[string]any{"imei": imei, "label": "Truck 1 tracker", "truckId": "truck_1",
			"truckLicensePlate": "70-1234", "status": "active", "createdAt": ts(ut.Add(-48 * time.Hour)), "createdBy": "uid_owner",
			"keyRotatedAt": ts(ut.Add(-48 * time.Hour)), "lastSeenAt": ts(ut), "fwVersion": "0.5.1+0a1b2c3d",
			"lastStatus": map[string]any{"vbat": 3.75, "backlog": int64(0), "mode": "moving"}, "lastPointAt": ts(t0)})
	}
	point := func(at time.Time, lat float64, hdop, sats any) map[string]any {
		return map[string]any{"t": ts(at), "lat": lat, "lng": 100.5, "spd": 42.5, "crs": int64(181), "hdop": hdop, "sats": sats}
	}
	track := func(imei string, first time.Time, truck, mode string, pts ...any) dump.Doc {
		id := fmt.Sprintf("%s_%d", imei, first.Unix())
		return doc("gps_tracks", id, ut, map[string]any{"deviceId": imei, "truckId": truck, "truckLicensePlate": "70-1234",
			"dateStr": "2026-12-01", "firstAt": ts(first), "pointCount": int64(len(pts)), "mode": mode, "fwVersion": "0.5.1+0a1b2c3d",
			"receivedAt": ts(ut), "points": pts})
	}
	marker := func(at, gpsTime time.Time, lat float64) dump.Doc {
		return doc("vehicle_locations", "lt_"+a, at, map[string]any{"source": "logitrack_gps", "deviceId": a, "truckId": "truck_1",
			"licensePlate": "70-1234", "lat": lat, "lng": 100.5, "speed": int64(42), "heading": int64(181), "moving": true,
			"engineOn": true, "lastGPSTime": ts(gpsTime), "updatedAt": ts(at)})
	}
	base := map[string][]dump.Doc{
		"trucks": {doc("trucks", "truck_1", ut, map[string]any{"licensePlate": "70-1234", "province": "กรุงเทพมหานคร",
			"brand": "ISUZU", "model": "FRR", "color": "ขาว", "type": "6 Wheels", "year": int64(2020), "truckStatus": "active"})},
		"gps_devices": {device(a)},
		"gps_device_keys": {
			doc("gps_device_keys", a, ut, map[string]any{"keyHash": keyHash, "updatedAt": ts(ut)}),
			doc("gps_device_keys", b, ut, map[string]any{"keyHash": keyHash}), // device b loads in the second run
			doc("gps_device_keys", c, ut, map[string]any{"keyHash": "not-a-digest"}),
		},
		"gps_tracks": {
			track(a, t0, "truck_1", "moving", point(t0, 13.75, 0.9, int64(16)), point(t0.Add(2*time.Second), 13.7501, nil, nil)),
			track(a, t0.Add(time.Minute), "truck_gone", "parked", point(t0.Add(time.Minute), 13.76, 1.2, int64(9))),
			track(b, t0, "truck_1", "moving", point(t0, 13.8, 0.9, int64(16))),
			// Wrong partition time in the document key is a finding, not a batch to import.
			track(a, t0.Add(time.Hour), "truck_1", "moving", point(t0, 13.8, 0.9, int64(16))),
		},
		"vehicle_locations": {marker(ut, t0.Add(time.Minute), 13.76)},
	}
	load := func(docs map[string][]dump.Doc, o LoadOptions) *dump.Dump {
		t.Helper()
		dir := t.TempDir()
		w, err := dump.NewWriter(dir, ut.Add(time.Hour), "p", "")
		if err != nil {
			t.Fatal(err)
		}
		for coll, list := range docs {
			if err := w.WriteCollection(coll, false, list); err != nil {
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
		if _, err := e.Load(ctx, dd, o); err != nil {
			t.Fatal(err)
		}
		return dd
	}
	scalar := func(sql string, args ...any) string {
		t.Helper()
		var s *string
		if err := pool.QueryRow(ctx, sql, args...).Scan(&s); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
		if s == nil {
			return "<nil>"
		}
		return *s
	}
	outcomes := func(want map[string]Outcome) {
		t.Helper()
		for path, w := range want {
			if got := scalar(`SELECT status FROM etl.source_docs WHERE doc_path = $1`, path); got != string(w) {
				t.Errorf("%s: %s, want %s", path, got, w)
			}
		}
	}
	keyA, trackA0, trackA1, trackB := "gps_device_keys/"+a, fmt.Sprintf("gps_tracks/%s_%d", a, t0.Unix()),
		fmt.Sprintf("gps_tracks/%s_%d", a, t0.Add(time.Minute).Unix()), fmt.Sprintf("gps_tracks/%s_%d", b, t0.Unix())

	load(base, LoadOptions{})
	outcomes(map[string]Outcome{"gps_devices/" + a: Loaded, keyA: Loaded, "gps_device_keys/" + b: Rejected,
		fmt.Sprintf("gps_tracks/%s_%d", a, t0.Add(time.Hour).Unix()): Rejected,
		"gps_device_keys/" + c: Rejected, trackA0: Loaded, trackA1: Loaded, trackB: Rejected, "vehicle_locations/lt_" + a: Loaded})

	if got := scalar(`SELECT format('%s|%s|%s|%s|%s|%s|%s|%s|%s', d.tenant_source, t.license_plate, d.truck_license_plate, d.label,
		d.status, d.fw_version, d.last_status->>'vbat', encode(d.key_hash, 'hex') = $2, d.created_by_name)
		FROM gps_devices d JOIN trucks t ON t.id = d.truck_id AND t.tenant_id = d.tenant_id WHERE d.imei = $1`, a, keyHash); got !=
		"truck|70-1234|70-1234|Truck 1 tracker|active|0.5.1+0a1b2c3d|3.75|t|uid_owner" {
		t.Errorf("device: %s", got)
	}
	if got := scalar(`SELECT format('%s|%s|%s|%s', last_lat, last_speed_kmh, last_moving, last_point_at = $2) FROM gps_devices WHERE imei = $1`,
		a, t0.Add(time.Minute)); got != "13.76|42.0|t|t" {
		t.Errorf("live marker: %s", got)
	}
	// One gps_fixes row per point: seconds after t0, 1e-7 degree, 0.1 km/h, 0.1 degree, HDOP x10, satellites; the truck
	// frozen as the document names it, the device's tenant, the document's receivedAt.
	if got := scalar(`SELECT string_agg(format('%s %s %s %s %s %s %s %s %s', extract(epoch FROM f.recorded_at)::bigint - $2, f.lat_e7,
		f.speed_dkmh, f.heading_ddeg, coalesce(f.hdop_x10::text, '-'), coalesce(f.sats::text, '-'), f.truck_id IS NOT NULL,
		f.tenant_id = d.tenant_id, f.received_at = $3), ', ' ORDER BY f.recorded_at)
		FROM gps_fixes f JOIN gps_devices d ON d.id = f.device_id WHERE d.imei = $1`, a, t0.Unix(), ut); got !=
		"0 137500000 425 1810 9 16 t t t, 2 137501000 425 1810 - - t t t, 60 137600000 425 1810 12 9 f t t" {
		t.Errorf("fixes: %s", got)
	}
	if got := scalar(`SELECT string_agg(field || ' ' || reason_code || ' ' || coalesce(raw_value::text, 'null'), ', ' ORDER BY field)
		FROM etl.quarantine WHERE doc_path = $1 AND resolved_at IS NULL`, "gps_device_keys/"+c); got != "keyHash missing_required null" {
		t.Errorf("bad key finding (no hash in it): %s", got)
	}
	if got := scalar(`SELECT string_agg(field || ' ' || reason_code, ', ') FROM etl.quarantine WHERE doc_path = $1 AND resolved_at IS NULL`,
		trackA1); got != "truckId truck_unresolved" {
		t.Errorf("unresolved truck finding: %s", got)
	}

	// Run 2: device b arrives, so its key and track (unchanged at source) apply now; an older marker never moves it back.
	second := map[string][]dump.Doc{}
	for k, v := range base {
		second[k] = v
	}
	second["gps_devices"] = []dump.Doc{device(a), device(b)}
	second["vehicle_locations"] = []dump.Doc{marker(ut.Add(time.Hour), t0, 13.5)}
	load(second, LoadOptions{})
	outcomes(map[string]Outcome{"gps_device_keys/" + b: Loaded, trackB: Loaded, "vehicle_locations/lt_" + a: Loaded})
	if got := scalar(`SELECT format('%s|%s', encode(key_hash, 'hex') = $2, last_lat) FROM gps_devices WHERE imei = $1`, b, keyHash); got != "t|" {
		t.Errorf("device b: %s", got)
	}
	if got := scalar(`SELECT last_lat::text FROM gps_devices WHERE imei = $1`, a); got != "13.76" {
		t.Errorf("an older marker moved the device back: %s", got)
	}

	// A forced reload maps every document again and changes nothing.
	dd := load(second, LoadOptions{Force: true})
	if got := scalar(`SELECT format('%s %s', (SELECT count(*) FROM gps_devices), (SELECT count(*) FROM gps_fixes))`); got != "2 4" {
		t.Errorf("rows after a forced reload: %s", got)
	}
	// Reconciliation finds the first point of each loaded batch by the primary key.
	rec, err := e.Reconcile(ctx, dd, ReconcileOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var targets []string
	for _, c := range rec.Checks {
		if c.Name == "targets" && strings.HasPrefix(c.Key, "gps_tracks") {
			targets = append(targets, fmt.Sprintf("%s %s/%s %t", c.Key, c.Source, c.Target, c.OK))
		}
	}
	if got := strings.Join(targets, ", "); got != "gps_tracks -> gps_fixes 3/3 true" {
		t.Errorf("reconcile targets: %s", got)
	}
}
