package cartrack

import (
	"bytes"
	"io"
	"net/http"
	"strconv"
	"testing"
)

// Keep the transport in memory so this measures the HTTP response read,
// size checks, decoding and projection without network timing noise.
type fleetResponse []byte

func (f fleetResponse) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: http.StatusOK, ContentLength: int64(len(f)),
		Body: io.NopCloser(bytes.NewReader(f)),
	}, nil
}

func BenchmarkVehicleStatus(b *testing.B) {
	var data bytes.Buffer
	data.WriteString(`{"data":[`)
	const size = 1000
	for i := range size {
		if i > 0 {
			data.WriteByte(',')
		}
		data.WriteString(`{"vehicle_id":` + strconv.Itoa(i) + `,"registration":"70-1234","speed":61.5,"bearing":182,"ignition":true,"event_ts":"2026-03-06 10:18:26+07","location":{"latitude":13.75,"longitude":100.5,"position_description":"Rama IV"},"driver":{"first_name":"Somchai","last_name":"J"},"odometer":250000500,"fuel":{"level":60.5,"precentage_left":45.25}}`)
	}
	data.WriteString(`]}`)
	c, err := New(Config{BaseURL: "https://fleet.invalid", Username: testUser, Password: testPass,
		HTTP: &http.Client{Transport: fleetResponse(data.Bytes())}})
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.SetBytes(int64(data.Len()))
	for b.Loop() {
		st, err := c.VehicleStatus(b.Context())
		if err != nil || len(st.Vehicles) != size {
			b.Fatalf("got %d vehicles, err %v", len(st.Vehicles), err)
		}
	}
}
