package cartrack

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFleetEvents(t *testing.T) {
	from := time.Date(2026, 11, 15, 17, 0, 0, 0, time.UTC)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		u, p, _ := r.BasicAuth()
		if r.URL.Path != "/prefix/rest/vehicles/events" || q.Get("start_timestamp") != "2026-11-16 00:00:00" || q.Get("end_timestamp") != "2026-11-16 23:59:59" || q.Get("limit") != "1000" || u != testUser || p != testPass {
			t.Error("wrong path, auth or Bangkok day")
		}
		if q.Get("page") == "1" {
			w.Header().Set("Retry-After", "30")
			w.WriteHeader(429)
			return
		}
		_, _ = fmt.Fprint(w, `{"meta":{"current_page":2,"last_page":2,"per_page":1000,"total":1001},"data":[{"vehicle_id":" 00123 ","speed":2.5,"ignition":false,"latitude":13.1,"longitude":100.1,"event_ts":"2026-11-16 00:00:00+07","driver":{"ignored":true}}]}`)
	}))
	defer srv.Close()
	h, err := New(Config{BaseURL: srv.URL + "/prefix", Username: testUser, Password: testPass})
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Events(context.Background(), from, from.Add(24*time.Hour), 1)
	var he *EventHTTPError
	if !errors.As(err, &he) || he.Status != 429 || he.RetryAfter != 30*time.Second {
		t.Fatalf("limit: %v", err)
	}
	page, err := h.Events(context.Background(), from, from.Add(24*time.Hour), 2)
	if err != nil || len(page.Events) != 1 {
		t.Fatalf("page: %v", err)
	}
	v := page.Events[0]
	if v.VehicleID != "00123" || !v.EventAt.Equal(from) || *v.Lat != 13.1 || *v.Lng != 100.1 || *v.EngineOn || *v.SpeedKmh != 2.5 {
		t.Fatal("wrong fleet event")
	}
}

func TestRejectIncompleteEventPages(t *testing.T) {
	const empty = `{"data":[],"meta":{"current_page":1,"last_page":0,"total":0,"per_page":1000}}`
	if _, err := parseEvents(strings.NewReader(empty), 1); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{empty + "{}", `{"data":[]}`, empty[:len(empty)-2], strings.Replace(empty, "[]", "[{}]", 1), strings.Replace(empty, `"total":0`, `"total":1`, 1)} {
		if _, err := parseEvents(strings.NewReader(s), 1); err == nil {
			t.Fatalf("accepted %s", s)
		}
	}
}
