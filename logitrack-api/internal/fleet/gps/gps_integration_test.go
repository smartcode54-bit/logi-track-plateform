//go:build integration

// Integration tests of the GPS tracker port (ADR 0034): the devices of the Security Center under RLS, and the tracker
// upload through the public listener with the request bodies logitrack-firmware 0.5.x builds (uplink.cpp buildBody,
// track.cpp appendBatchJson), against PostgreSQL 18 with the full goose chain as logitrack_app.
package gps_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v3"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db/pgtest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/ingress"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/migrate/migratetest"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/migrations"
)

func TestMain(m *testing.M) { os.Exit(pgtest.Main(m)) }

const imei = "490154203237518" // valid Luhn

// now is the server clock of the tests; the firmware's points are a few seconds before it.
var now = time.Date(2026, 12, 4, 3, 0, 0, 0, time.UTC)

type world struct {
	t                    *testing.T
	etl                  *pgx.Conn
	svc                  *gps.Service
	app                  *fiber.App
	O, C, user           uuid.UUID
	truckO1, truckO2, tC uuid.UUID
}

func (w *world) id(sql string, args ...any) uuid.UUID {
	w.t.Helper()
	var id uuid.UUID
	if err := w.etl.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		w.t.Fatalf("%v\n%s", err, sql)
	}
	return id
}

func (w *world) scalar(sql string, args ...any) string {
	w.t.Helper()
	var s *string
	if err := w.etl.QueryRow(context.Background(), sql, args...).Scan(&s); err != nil {
		w.t.Fatalf("%v\n%s", err, sql)
	}
	if s == nil {
		return "<nil>"
	}
	return *s
}

func newWorld(t *testing.T) *world {
	t.Helper()
	ctx := context.Background()
	d := pgtest.NewDatabase(t)
	if _, err := migratetest.Runner(t, d, migrations.FS).Up(ctx); err != nil {
		t.Fatal(err)
	}
	w := &world{t: t}
	var err error
	if w.etl, err = pgx.Connect(ctx, d.URL(db.RoleETL)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.etl.Close(context.Background()) })
	if _, err := w.etl.Exec(ctx, `SELECT set_config('app.bypass_tenant', 'on', false)`); err != nil {
		t.Fatal(err)
	}
	if w.svc, err = gps.New(gps.Deps{Pool: d.Pool(t, db.RoleApp), Now: func() time.Time { return now }}); err != nil {
		t.Fatal(err)
	}
	w.O = w.id(`INSERT INTO tenants (kind, name_th) VALUES ('own_fleet', 'กองรถ') RETURNING id`)
	w.C = w.id(`INSERT INTO tenants (kind, name_th, legal_type) VALUES ('carrier', 'ซี', 'company') RETURNING id`)
	w.user = w.id(`INSERT INTO users (email, display_name) VALUES ('owner@example.test', 'Owner') RETURNING id`)
	truck := func(tenant uuid.UUID, plate string) uuid.UUID {
		return w.id(`INSERT INTO trucks (tenant_id, tenant_source, ownership_type, license_plate, province, status, brand, model,
			year, color, type_raw, vehicle_class) VALUES ($1, 'self', 'own', $2, 'กรุงเทพมหานคร', 'active',
			'Isuzu', 'FRR', 2022, 'ขาว', '6 Wheels', '6WH') RETURNING id`, tenant, plate)
	}
	w.truckO1, w.truckO2, w.tC = truck(w.O, "70-0001"), truck(w.O, "70-0002"), truck(w.C, "70-0003")

	// The public listener only, as the VM serves it: the devices group must not be reachable there.
	w.app = fiber.New(fiber.Config{ErrorHandler: httpx.ErrorHandler(zerolog.Nop())})
	noAuth := func(c fiber.Ctx) error { return httpx.ErrUnauthenticated() }
	ingress.Mount(w.app, ingress.Public, gps.Groups(w.svc, noAuth), []string{gps.PublicPrefix})
	return w
}

func (w *world) admin(tenant uuid.UUID) *authz.Principal {
	return &authz.Principal{UserID: w.user, TenantID: &tenant, TenantRole: authz.TenantAdmin, Steward: tenant == w.O}
}

func code(t *testing.T, err error) (int, string) {
	t.Helper()
	var he *httpx.Error
	if !errors.As(err, &he) {
		t.Fatalf("not an httpx error: %v", err)
	}
	return he.Status, he.Code
}

// body is what Uplink::buildBody sends: the status, then the batches as appendBatchJson writes them.
func body(batches ...string) string {
	return `{"v":1,"fw":"0.5.1+0a1b2c3d","status":{"vbat":3.751,"vbatMin":3.712,"gps":4,"net":3,"rsrp":-88,` +
		`"modemDrops":0,"backlog":` + fmt.Sprint(len(batches)) + `,"droppedBatches":0,"mode":"moving","uptimeS":5421,` +
		`"bootReason":"power-on"},"batches":[` + strings.Join(batches, ",") + `]}`
}

// batch is one appendBatchJson batch of n points 2 s apart from t0, near Bangkok; hdop/sats -1 = not reported.
func batch(mode string, t0 time.Time, n int, lat float64) string {
	pts := make([]string, n)
	for i := range pts {
		pts[i] = fmt.Sprintf("[%d,%.6f,100.501765,%d.%d,181.0,0.9,16]", t0.Unix()+int64(2*i), lat+float64(i)*0.0001, 40+i, i%10)
	}
	if n > 0 {
		pts[n-1] = strings.Replace(pts[n-1], "0.9,16]", "-1,-1]", 1)
	}
	return `{"mode":"` + mode + `","pts":[` + strings.Join(pts, ",") + `]}`
}

type answer struct {
	status int
	OK     bool `json:"ok"`
	Error  string
	gps.IngestResult
}

func (w *world) post(imei, auth, b string, header bool) answer {
	w.t.Helper()
	url := gps.PublicPrefix + gps.IngestPath + "?d=" + imei
	if header {
		url = gps.PublicPrefix + gps.IngestPath
	}
	req := httptest.NewRequest(http.MethodPost, url, strings.NewReader(b))
	req.Header.Set("Content-Type", "application/json") // AT+HTTPPARA="CONTENT"
	if header {
		req.Header.Set("X-Device-Id", imei)
	}
	if auth != "" {
		req.Header.Set("Authorization", "Bearer "+auth) // AT+HTTPPARA="USERDATA"
	}
	res, err := w.app.Test(req)
	if err != nil {
		w.t.Fatal(err)
	}
	raw, _ := io.ReadAll(res.Body)
	var a answer
	if err := json.Unmarshal(raw, &a); err != nil {
		w.t.Fatalf("%d %s: %v", res.StatusCode, raw, err)
	}
	a.status = res.StatusCode
	return a
}

func TestDeviceIngest(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	label := " Truck 1 tracker "
	reg, err := w.svc.Register(ctx, w.admin(w.O), gps.RegisterInput{IMEI: imei, Label: &label, TruckID: &w.truckO1})
	if err != nil {
		t.Fatal(err)
	}
	key := reg.Key
	if len(key) != 43 || reg.Device.Label != "Truck 1 tracker" || !reg.Device.HasKey || *reg.Device.TruckLicensePlate != "70-0001" ||
		reg.Device.TenantID != w.O || reg.Device.CreatedByName == nil || *reg.Device.CreatedByName != "Owner" {
		t.Fatalf("register: %+v", reg)
	}
	if raw, _ := json.Marshal(reg.Device); strings.Contains(string(raw), "key") && !strings.Contains(string(raw), `"hasKey"`) ||
		strings.Contains(string(raw), "Hash") || strings.Contains(string(raw), key) {
		t.Errorf("the device DTO carries key material: %s", raw)
	}
	if got := w.scalar(`SELECT encode(key_hash, 'hex') FROM gps_devices WHERE imei = $1`, imei); got != fmt.Sprintf("%x", gps.HashKey(key)) {
		t.Error("only sha256(key) is stored")
	}

	t.Run("register refusals", func(t *testing.T) {
		if _, err := w.svc.Register(ctx, w.admin(w.C), gps.RegisterInput{IMEI: imei}); err == nil {
			t.Fatal("an IMEI is registered once across tenants")
		} else if s, c := code(t, err); s != http.StatusConflict || c != "already_exists" {
			t.Errorf("%d %s", s, c)
		}
		if _, err := w.svc.Register(ctx, w.admin(w.O), gps.RegisterInput{IMEI: "490154203237519"}); err == nil {
			t.Error("a bad check digit is refused")
		}
		if _, err := w.svc.Register(ctx, w.admin(w.O), gps.RegisterInput{IMEI: "356938035643809", TruckID: &w.tC}); err == nil {
			t.Error("a truck of another tenant is refused")
		} else if s, c := code(t, err); s != http.StatusUnprocessableEntity || c != "invalid_argument" {
			t.Errorf("%d %s", s, c)
		}
	})

	t0 := now.Add(-90 * time.Second)
	three := body(batch("moving", t0, 15, 13.7563), batch("moving", t0.Add(30*time.Second), 15, 95), batch("parked", t0.Add(60*time.Second), 1, 13.76))

	t.Run("firmware batches: AC7 one bad batch is rejected alone", func(t *testing.T) {
		a := w.post(imei, key, three, false)
		if a.status != http.StatusOK || !a.OK || len(a.Accepted) != 2 || len(a.Rejected) != 1 || a.Rejected[0].Index != 1 ||
			!strings.Contains(a.Rejected[0].Reason, "lat") || a.ServerTime != now.Unix() {
			t.Fatalf("%+v", a)
		}
		if a.Accepted[0] != fmt.Sprintf("%s_%d", imei, t0.Unix()) {
			t.Errorf("track key %s", a.Accepted[0])
		}
		// One gps_fixes row per point of the two accepted batches (15 + 1), the device's tenant and truck frozen on each.
		if got := w.scalar(`SELECT format('%s %s', count(*), bool_and(tenant_id = $2 AND truck_id = $1)) FROM gps_fixes`, w.truckO1, w.O); got != "16 t" {
			t.Errorf("fixes: %s", got)
		}
		if got := w.scalar(`SELECT format('%s %s %s %s %s %s %s', extract(epoch FROM recorded_at)::bigint, lat_e7, lng_e7, speed_dkmh,
			heading_ddeg, coalesce(hdop_x10::text, '-'), coalesce(sats::text, '-')) FROM gps_fixes WHERE recorded_at = $1`,
			t0.Add(26*time.Second)); got != fmt.Sprintf("%d 137576000 1005017650 533 1810 9 16", t0.Unix()+26) {
			t.Errorf("stored fix (1e-7 degree, 0.1 km/h, 0.1 degree, hdop x10): %s", got)
		}
		if got := w.scalar(`SELECT format('%s %s %s', speed_dkmh, hdop_x10 IS NULL, sats IS NULL) FROM gps_fixes WHERE recorded_at = $1`,
			t0.Add(28*time.Second)); got != "544 t t" {
			t.Errorf("-1 = not reported: %s", got)
		}
		if got := w.scalar(`SELECT format('%s %s %s %s %s %s', fw_version, last_status->>'backlog', last_point_at = $2, last_lat, last_speed_kmh, last_moving)
			FROM gps_devices WHERE imei = $1`, imei, t0.Add(60*time.Second)); got != "0.5.1+0a1b2c3d 3 t 13.76 40.0 f" {
			t.Errorf("device status / live marker: %s", got)
		}
	})

	t.Run("AC5 a retried upload is accepted again without a second row", func(t *testing.T) {
		a := w.post(imei, key, three, true) // X-Device-Id instead of ?d=
		if a.status != http.StatusOK || len(a.Accepted) != 2 {
			t.Fatalf("%+v", a)
		}
		if n := w.scalar(`SELECT count(*)::text FROM gps_fixes`); n != "16" {
			t.Errorf("%s rows", n)
		}
	})

	t.Run("AC8 a late backlog never drags the marker backwards", func(t *testing.T) {
		a := w.post(imei, key, body(batch("moving", t0.Add(-20*time.Minute), 3, 13.5)), false)
		if a.status != http.StatusOK || len(a.Accepted) != 1 {
			t.Fatalf("%+v", a)
		}
		if got := w.scalar(`SELECT format('%s %s', last_point_at = $2, last_lat) FROM gps_devices WHERE imei = $1`, imei, t0.Add(60*time.Second)); got != "t 13.76" {
			t.Errorf("marker moved back: %s", got)
		}
	})

	t.Run("AC3 a heartbeat stores no history", func(t *testing.T) {
		before := w.scalar(`SELECT count(*)::text FROM gps_fixes`)
		if a := w.post(imei, key, body(), false); a.status != http.StatusOK || len(a.Accepted) != 0 {
			t.Fatalf("%+v", a)
		}
		if after := w.scalar(`SELECT count(*)::text FROM gps_fixes`); after != before {
			t.Errorf("%s -> %s rows", before, after)
		}
	})

	t.Run("refusals", func(t *testing.T) {
		for name, c := range map[string]struct {
			imei, key, body string
			status          int
		}{
			"wrong key":      {imei, strings.Repeat("x", 43), three, 401},
			"unknown device": {"356938035643809", key, three, 401},
			"bad imei":       {"490154203237519", key, three, 401},
			"no key":         {imei, "", three, 401},
			"v2":             {imei, key, `{"v":2,"batches":[]}`, 400},
			"not json":       {imei, key, `hello`, 400},
			"too large":      {imei, key, body(strings.Repeat(batch("moving", t0, 1, 13)+",", 3000) + batch("moving", t0, 1, 13)), 413},
		} {
			if a := w.post(c.imei, c.key, c.body, false); a.status != c.status || a.OK {
				t.Errorf("%s: %+v", name, a)
			}
		}
	})

	t.Run("AC6 rotate: the old key stops working", func(t *testing.T) {
		rot, err := w.svc.RotateKey(ctx, w.admin(w.O), reg.Device.ID)
		if err != nil {
			t.Fatal(err)
		}
		if a := w.post(imei, key, body(), false); a.status != http.StatusUnauthorized {
			t.Errorf("old key: %d", a.status)
		}
		if a := w.post(imei, rot.Key, body(), false); a.status != http.StatusOK {
			t.Errorf("new key: %d", a.status)
		}
		key = rot.Key
	})

	t.Run("AC6 a disabled device is 403", func(t *testing.T) {
		off, on := gps.StatusDisabled, gps.StatusActive
		if _, err := w.svc.Update(ctx, w.admin(w.O), reg.Device.ID, gps.UpdateInput{Status: &off}); err != nil {
			t.Fatal(err)
		}
		if a := w.post(imei, key, three, false); a.status != http.StatusForbidden {
			t.Errorf("%d", a.status)
		}
		if _, err := w.svc.Update(ctx, w.admin(w.O), reg.Device.ID, gps.UpdateInput{Status: &on}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("AC8 R14 truckId is frozen at ingest; a new truck clears the marker", func(t *testing.T) {
		var in gps.UpdateInput
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"truckId":%q}`, w.truckO2)), &in); err != nil {
			t.Fatal(err)
		}
		d, err := w.svc.Update(ctx, w.admin(w.O), reg.Device.ID, in)
		if err != nil {
			t.Fatal(err)
		}
		if *d.TruckID != w.truckO2 || *d.TruckLicensePlate != "70-0002" || d.LastPointAt != nil || d.Label != "Truck 1 tracker" {
			t.Errorf("rebind: %+v", d)
		}
		if a := w.post(imei, key, body(batch("moving", now.Add(-10*time.Second), 3, 13.8)), false); a.status != http.StatusOK {
			t.Fatalf("%+v", a)
		}
		if got := w.scalar(`SELECT format('%s %s', count(*) FILTER (WHERE truck_id = $1), count(*) FILTER (WHERE truck_id = $2)) FROM gps_fixes`,
			w.truckO1, w.truckO2); got != "19 3" {
			t.Errorf("history rewritten: %s", got)
		}
		if err := json.Unmarshal([]byte(`{"truckId":null}`), &in); err != nil {
			t.Fatal(err)
		}
		if d, err := w.svc.Update(ctx, w.admin(w.O), reg.Device.ID, in); err != nil || d.TruckID != nil || d.TruckLicensePlate != nil {
			t.Errorf("unbind: %+v %v", d, err)
		}
	})

	t.Run("tenant isolation", func(t *testing.T) {
		list, err := w.svc.List(ctx, w.admin(w.C))
		if err != nil || len(list) != 0 {
			t.Errorf("C sees %d devices (%v)", len(list), err)
		}
		if list, _ := w.svc.List(ctx, w.admin(w.O)); len(list) != 1 {
			t.Errorf("O sees %d devices", len(list))
		}
		if _, err := w.svc.RotateKey(ctx, w.admin(w.C), reg.Device.ID); err == nil {
			t.Error("C rotated O's key")
		} else if s, _ := code(t, err); s != http.StatusNotFound {
			t.Errorf("%d", s)
		}
	})

	t.Run("route history: one truck, one Bangkok day, frozen truck, tenant gate", func(t *testing.T) {
		// Bangkok 2026-12-03 runs 2026-12-02T17:00Z .. 2026-12-03T17:00Z: of a batch across midnight only the points from
		// 17:00Z count, a batch at 17:00Z on the 3rd belongs to the next day.
		dev2 := "356938035643809"
		r2, err := w.svc.Register(ctx, w.admin(w.O), gps.RegisterInput{IMEI: dev2, TruckID: &w.truckO1})
		if err != nil {
			t.Fatal(err)
		}
		dayStart := time.Date(2026, 12, 2, 17, 0, 0, 0, time.UTC)
		for _, at := range []time.Time{dayStart.Add(-15 * time.Minute), dayStart.Add(-2 * time.Second), dayStart.Add(2 * time.Hour), dayStart.Add(24 * time.Hour)} {
			// The same batch twice in one request, and a batch overlapping it by one point: one row per second.
			b := batch("moving", at, 3, 13.7)
			if a := w.post(dev2, r2.Key, body(b, b, batch("moving", at.Add(4*time.Second), 1, 13.7)), false); a.status != http.StatusOK ||
				len(a.Accepted) != 3 || a.Accepted[0] != a.Accepted[1] {
				t.Fatalf("%+v", a)
			}
		}
		tracks, err := w.svc.Tracks(ctx, w.admin(w.O), w.truckO1, "2026-12-03")
		if err != nil {
			t.Fatal(err)
		}
		if len(tracks) != 1 || tracks[0].Mode != "tracker" || !tracks[0].FirstAt.Equal(dayStart) ||
			!tracks[0].LastAt.Equal(dayStart.Add(2*time.Hour+4*time.Second)) || *tracks[0].TruckLicensePlate != "70-0001" {
			t.Fatalf("the day: %+v", tracks)
		}
		var pts [][]any
		if err := json.Unmarshal(tracks[0].Points, &pts); err != nil || len(pts) != 5 || pts[0][0] != float64(dayStart.Unix()) ||
			pts[1][5] != nil || pts[2][5] != 0.9 || pts[2][6] != float64(16) {
			t.Errorf("points in time order, wire tuples: %s %v", tracks[0].Points, err)
		}
		if other, err := w.svc.Tracks(ctx, w.admin(w.C), w.truckO1, "2026-12-03"); err != nil || len(other) != 0 {
			t.Errorf("C reads %d of O's tracks (%v)", len(other), err)
		}
		if _, err := w.svc.Tracks(ctx, w.admin(w.O), w.truckO1, "2026-13-01"); err == nil {
			t.Error("a bad date is refused")
		}
	})

	t.Run("the public listener serves the upload only", func(t *testing.T) {
		res, err := w.app.Test(httptest.NewRequest(http.MethodGet, gps.DevicesPrefix, nil))
		if err != nil || res.StatusCode != http.StatusNotFound {
			t.Errorf("GET %s on the public listener: %v %v", gps.DevicesPrefix, res.StatusCode, err)
		}
	})
}

func TestStopPlaces(t *testing.T) {
	w := newWorld(t)
	party := w.id(`INSERT INTO billing_parties(kind, tenant_id) VALUES ('tenant', $1) RETURNING id`, w.O)
	if _, err := w.etl.Exec(context.Background(), `INSERT INTO hubs(source_id,name_th,name_en,latitude,longitude,network,linked_party_id)
		VALUES ('A','A','Nearest',13.7,100.5,'SPX',NULL),
		       ('B','Other',NULL,13.7,100.5,'SPX',NULL),
		       ('C','ไทย','English',13.701,100.5,'SPX',NULL),
		       ('D','D',NULL,14,101,'SPX',$1),
		       ('E','Origin',NULL,0,0,'SPX',NULL),
		       ('F','Date line',NULL,0,179.999,'SPX',NULL)`, party); err != nil {
		t.Fatal(err)
	}
	p := w.admin(w.C)
	app := fiber.New(fiber.Config{ErrorHandler: httpx.ErrorHandler(zerolog.Nop())})
	ingress.Mount(app, ingress.Internal, gps.Groups(w.svc, func(c fiber.Ctx) error {
		authz.SetPrincipal(c, p)
		return c.Next()
	}), nil)
	post := func(server *fiber.App, body string, want int) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/v1/gps/stop-places", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		res, err := server.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Body.Close() }()
		data, _ := io.ReadAll(res.Body)
		if res.StatusCode != want {
			t.Fatalf("status %d want %d: %s", res.StatusCode, want, data)
		}
		return string(data)
	}
	const input = `{"stops":[{"lat":13.701,"lng":100.5},{"lat":0,"lng":0},{"lat":13.7,"lng":100.5},
		{"lat":14,"lng":101},{"lat":0,"lng":-179.999},{"lat":13.704,"lng":100.5},{"lat":13.701,"lng":100.5}]}`
	post(w.app, input, http.StatusNotFound)
	post(app, input, http.StatusForbidden)
	p.Caps = authz.RoleCaps(authz.TenantAdmin, false, nil)
	if got := post(app, input, http.StatusOK); got != `{"data":["ไทย",null,"Nearest","D","Date line",null,"ไทย"]}` {
		t.Errorf("ordered labels, ties, radius and masked tenant name: %s", got)
	}
	p = w.admin(w.O)
	p.Caps = authz.RoleCaps(authz.TenantAdmin, true, nil)
	if got := post(app, `{"stops":[{"lat":14,"lng":101}]}`, http.StatusOK); got != `{"data":["กองรถ"]}` {
		t.Errorf("visible linked name: %s", got)
	}
	for _, invalid := range []string{`{}`, `{"stops":[{}]}`, `{"stops":[{"lat":91,"lng":1}]}`,
		`{"stops":[{"lat":1,"lng":-181}]}`, `{"stops":[` + strings.Repeat(`{},`, 480) + `{}]}`} {
		post(app, invalid, http.StatusUnprocessableEntity)
	}
}

func TestCartrackDaySourcesAndTenant(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	from, to, _ := gps.DayBounds("2026-12-14")
	for _, at := range []time.Time{from.Add(-time.Second), from, from.Add(time.Minute), to} {
		if _, err := w.etl.Exec(ctx, `INSERT INTO cartrack_fixes(tenant_id,truck_id,gps_vehicle_id,recorded_at,lat_e7,lng_e7,speed_dkmh)
VALUES ($1,$2,'00123',$3,137654321,1000000000,385)`, w.O, w.truckO1, at); err != nil {
			t.Fatal(err)
		}
	}
	for _, src := range []string{"cartrack", "auto"} {
		tracks, err := w.svc.History(ctx, w.admin(w.O), w.truckO1, "2026-12-14", src)
		if err != nil || len(tracks) != 1 {
			t.Fatalf("%s: %#v %v", src, tracks, err)
		}
		tr := tracks[0]
		want := fmt.Sprintf("[[%d,13.7654321,100,38.5,null,null,null],[%d,13.7654321,100,38.5,null,null,null]]", from.Unix(), from.Add(time.Minute).Unix())
		if tr.Mode != "snapshot" || string(tr.Points) != want || !tr.FirstAt.Equal(from) || !tr.LastAt.Equal(from.Add(time.Minute)) {
			t.Fatalf("bad points %s", tr.Points)
		}
		if rows, err := w.svc.History(ctx, w.admin(w.C), w.truckO1, "2026-12-14", src); err != nil || len(rows) != 0 {
			t.Fatalf("tenant boundary: %d %v", len(rows), err)
		}
	}
	for _, src := range []string{"", "tracker"} {
		if rows, err := w.svc.History(ctx, w.admin(w.O), w.truckO1, "2026-12-14", src); err != nil || len(rows) != 0 {
			t.Fatalf("mixed sources: %d %v", len(rows), err)
		}
	}
	if _, err := w.svc.History(ctx, w.admin(w.O), w.truckO1, "2026-12-14", "other"); err == nil {
		t.Fatal("unknown source accepted")
	}
}
