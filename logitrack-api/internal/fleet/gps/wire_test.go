package gps

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"
)

// A port of main's functions/src/core/gpsTrack.test.ts.

const now = int64(1_764_583_200) // 2025-12-01T10:00:00Z

func pt(t int64, lat float64) []any { return []any{float64(t), lat, 100.5, 42.5, 181.0, 0.9, 16.0} }

func batch(mode string, pts ...[]any) map[string]any {
	a := make([]any, len(pts))
	for i, p := range pts {
		a[i] = p
	}
	m := map[string]any{"pts": a}
	if mode != "" {
		m["mode"] = mode
	}
	return m
}

func TestParseBody(t *testing.T) {
	b, err := ParseBody([]byte(`{"v":1,"fw":"0.4.0+abc","status":{"vbat":3.75},"batches":[{"pts":[]}]}`))
	if err != nil || b.FW != "0.4.0+abc" || *b.Status.Vbat != 3.75 || len(b.Batches) != 1 {
		t.Fatalf("v1 envelope: %+v %v", b, err)
	}
	if b, err := ParseBody([]byte(`{"v":1,"status":{}}`)); err != nil || len(b.Batches) != 0 || b.FW != "unknown" {
		t.Errorf("a missing batches field is a heartbeat: %+v %v", b, err)
	}
	if _, err := ParseBody([]byte(`{"v":2,"batches":[]}`)); err == nil {
		t.Error("another payload version is refused")
	}
	many := `{"v":1,"batches":[` + strings.TrimSuffix(strings.Repeat(`{"pts":[]},`, MaxBatchesPerRequest+1), ",") + `]}`
	if _, err := ParseBody([]byte(many)); err == nil {
		t.Error("too many batches is refused")
	}
	for _, s := range []string{`"hello"`, `null`, `[1]`, `{`} {
		if _, err := ParseBody([]byte(s)); err == nil {
			t.Errorf("%s is refused", s)
		}
	}
}

func TestSanitizeStatus(t *testing.T) {
	s := SanitizeStatus(map[string]any{"vbat": 3.7, "gps": "4", "mode": "parked", "extra": "x", "bootReason": "power-on"})
	if *s.Vbat != 3.7 || s.GPS != nil || *s.Mode != Parked || *s.BootReason != "power-on" {
		t.Errorf("%+v", s)
	}
	raw, _ := json.Marshal(s)
	if strings.Contains(string(raw), "extra") {
		t.Errorf("junk kept: %s", raw)
	}
}

func TestValidateBatch(t *testing.T) {
	validate := func(input any, clock int64) (Batch, error) {
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		return ValidateBatch(raw, clock)
	}
	b, err := validate(batch("moving", pt(now-4, 13.75), pt(now-2, 13.75)), now)
	if err != nil {
		t.Fatal(err)
	}
	h, n := 0.9, 16.0
	want := Point{T: now - 4, Lat: 13.75, Lng: 100.5, Spd: 42.5, Crs: 181, HDOP: &h, Sats: &n}
	if got := b.Points[0]; got.T != want.T || got.Lat != want.Lat || *got.HDOP != h || *got.Sats != n || b.Mode != Moving {
		t.Errorf("compact array mapping: %+v", got)
	}

	b, err = validate(batch("", []any{float64(now), 13.0, 100.0, 0.0, 0.0}), now)
	if err != nil || b.Mode != Moving || b.Points[0].HDOP != nil || b.Points[0].Sats != nil {
		t.Errorf("mode defaults to moving, missing hdop/sats are null: %+v %v", b, err)
	}
	// Firmware sends -1 for "not reported".
	b, err = validate(batch("parked", []any{float64(now), 13.0, 100.0, 0.0, 0.0, -1.0, -1.0}), now)
	if err != nil || b.Mode != Parked || b.Points[0].HDOP != nil || b.Points[0].Sats != nil {
		t.Errorf("-1 hdop/sats are null: %+v %v", b, err)
	}

	for name, c := range map[string]struct {
		raw    any
		reason string
	}{
		"empty":        {batch(""), "no points"},
		"lat":          {batch("", pt(now, 95)), "lat"},
		"out of order": {batch("", pt(now, 13), pt(now-2, 13)), "not after"},
		"duplicate":    {batch("", pt(now, 13), pt(now, 13)), "not after"},
		"too old":      {batch("", pt(now-31*86400, 13)), "older"},
		"future":       {batch("", pt(now+3600, 13)), "future"},
		"fractional":   {batch("", []any{float64(now) + 0.5, 13.0, 100.0, 0.0, 0.0}), "integer"},
		"not object":   {"x", "object"},
	} {
		if _, err := validate(c.raw, now); err == nil || !strings.Contains(err.Error(), c.reason) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := validate(batch("", pt(now+60, 13)), now); err != nil {
		t.Errorf("a minute ahead is accepted: %v", err)
	}
	many := make([][]any, MaxPointsPerBatch+1)
	for i := range many {
		many[i] = pt(now-int64(len(many)-i)*2, 13)
	}
	if _, err := validate(batch("", many...), now); err == nil {
		t.Error("too many points is refused")
	}
}

func TestFirmwareBatchShape(t *testing.T) {
	// logitrack-firmware appendBatchJson (track.cpp): fixed decimals, hdop/sats -1 when unknown.
	raw := fmt.Sprintf(`{"v":1,"fw":"0.5.1+0a1b2c3d","status":{"vbat":3.751,"vbatMin":null,"gps":4,"net":3,"rsrp":null,`+
		`"modemDrops":0,"backlog":2,"droppedBatches":0,"mode":"moving","uptimeS":5421,"bootReason":"power-on"},"batches":[`+
		`{"mode":"moving","pts":[[%d,13.756331,100.501765,42.5,181.0,0.9,16],[%d,13.756400,100.501800,43.0,181.5,25.4,0]]}]}`, now-4, now-2)
	b, err := ParseBody([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if b.Status.VbatMin != nil || *b.Status.Backlog != 2 || *b.Status.Mode != Moving {
		t.Errorf("status: %+v", b.Status)
	}
	got, err := ValidateBatch(b.Batches[0], now)
	if err != nil {
		t.Fatal(err)
	}
	if p := got.Points[1]; *p.HDOP != 25.4 || *p.Sats != 0 {
		t.Errorf("0.5.1 sends the worst fixes as numbers, kept: %+v", p)
	}
	out, err := marshalPoints(got.Points)
	if err != nil {
		t.Fatal(err)
	}
	etl, err := json.Marshal(got.Points)
	if err != nil || string(etl) != string(out) {
		t.Fatalf("ETL and device wire array differ: %s %s %v", etl, out, err)
	}
	if want := fmt.Sprintf(`[[%d,13.756331,100.501765,42.5,181,0.9,16],[%d,13.7564,100.5018,43,181.5,25.4,0]]`, now-4, now-2); string(out) != want {
		t.Errorf("stored points\n%s\nwant\n%s", out, want)
	}
}

func TestIdsAndDates(t *testing.T) {
	if got := TrackKey("861234567890125", now); got != fmt.Sprintf("861234567890125_%d", now) {
		t.Error(got)
	}
	day := func(ts time.Time) string { return BangkokDate(ts.Unix()).Format(time.DateOnly) }
	if got := day(time.Date(2026, 12, 1, 16, 59, 59, 0, time.UTC)); got != "2026-12-01" {
		t.Error(got)
	}
	if got := day(time.Date(2026, 12, 1, 17, 0, 0, 0, time.UTC)); got != "2026-12-02" {
		t.Error("18:00Z is already the next day in Bangkok:", got)
	}
}

func TestValidIMEI(t *testing.T) {
	for s, want := range map[string]bool{"490154203237518": true, "490154203237519": false, "49015420323751": false,
		"49015420323751a": false, "": false} {
		if ValidIMEI(s) != want {
			t.Errorf("%q: want %t", s, want)
		}
	}
}

func TestDeviceKeys(t *testing.T) {
	a, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := NewKey()
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`).MatchString(a) || a == b {
		t.Errorf("keys %q %q", a, b)
	}
	h := HashKey(a)
	if !KeyMatches(h, a) || KeyMatches(h, b) || KeyMatches(nil, a) || KeyMatches([]byte("short"), a) {
		t.Error("only the key whose hash is stored matches")
	}
	for in, want := range map[string]string{"Bearer " + a: a, "bearer  " + a: a, "Bearer short": "", "": "", a: ""} {
		if got := ParseBearer(in); got != want {
			t.Errorf("ParseBearer(%q) = %q", in, got)
		}
	}
}

func TestBatchIsolationAndColumnTypes(t *testing.T) {
	raw := fmt.Sprintf(`{"v":1,"batches":[
		null,{"pts":{}},{"pts":[[%d,null,100,0,0]]},
		{"pts":[[%d,13,"100",0,0]]},{"pts":[[%d,13,100,{},0]]},
		{"mode":"parked","pts":[[%d,13,100,0,0,"1",null,{"extra":true}]]}
	]}`, now, now, now, now)
	body, err := ParseBody([]byte(raw))
	if err != nil || len(body.Batches) != 6 {
		t.Fatalf("batches %d, %v", len(body.Batches), err)
	}
	for i, want := range []string{"batch must be an object", "batch has no points", "point 0: lat out of range", "point 0: lng out of range", "point 0: speed out of range"} {
		if _, err := ValidateBatch(body.Batches[i], now); err == nil || err.Error() != want {
			t.Errorf("batch %d: got %v, want %s", i, err, want)
		}
	}
	got, err := ValidateBatch(body.Batches[5], now)
	if err != nil || got.Mode != Parked || len(got.Points) != 1 || got.Points[0].HDOP != nil || got.Points[0].Sats != nil {
		t.Fatalf("last batch %+v, %v", got, err)
	}
	if _, err := ParseBody([]byte(`{"v":1,"batches":false}`)); err == nil || err.Error() != "batches must be an array" {
		t.Fatalf("wrong envelope error: %v", err)
	}
}
