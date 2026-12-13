// Package cartrack is the Cartrack Fleet API client of the Go worker (P6, R70; main spec §7.4, Appendix B §B.5.3): GET
// {CARTRACK_API_BASE_URL}/rest/vehicles/status with HTTP Basic auth (CARTRACK_API_USERNAME, CARTRACK_API_PASSWORD) and a
// 20 s timeout (the legacy fetch had none, fn:cartrack.ts:66-72), and the tolerant parser of the legacy sync
// (syncVehicleLocations, fn:cartrack.ts:84-188). The worker's cartrack.sync consumer (internal/fleet/locations) is its
// only caller: the credentials live in the worker alone (main spec §16.1), never in the api.
//
// Nothing here reaches Cartrack unless a deployment sets the base URL and both credentials: none has a default, and the
// tests use an httptest server or a stub of Client. Errors never carry the base URL, the credentials or the response
// body: only the HTTP status, so a job's error column and the probe's answer name nothing secret.
package cartrack

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// StatusPath is the vehicle status endpoint below the base URL (legacy CARTRACK_API_URL, fn:cartrack.ts:30, whose
// origin is the production base URL https://fleetapi-th.cartrack.com).
const StatusPath = "/rest/vehicles/status"

// Timeout bounds one fetch (main spec §7.4: 20 s; the legacy fetch had no timeout).
const Timeout = 20 * time.Second

// maxBody bounds the response read: the status of every vehicle of the account, a few hundred bytes each.
const maxBody = 16 << 20

// Vehicle is one entry of the status response as the sync stores it (the CartrackVehicle fields of the legacy sync). A
// value the response does not carry, or carries with the wrong JSON type, is nil.
type Vehicle struct {
	// VehicleID is vehicle_id as text: the key trucks.gps_vehicle_id holds (GPSVehicleId).
	VehicleID           string
	Registration        string
	Lat, Lng            *float64
	SpeedKmh            *float64
	Heading             *float64 // bearing
	EngineOn            *bool    // ignition
	PositionDescription string
	DriverName          string     // driver.first_name + " " + driver.last_name, blanks dropped
	EventAt             *time.Time // event_ts ("2026-03-06 10:18:26+07")
	OdometerKm          *float64   // odometer (metres) / 1000
	FuelLevel           *float64
	FuelPercentage      *float64 // fuel.precentage_left (the API's spelling)
}

// Status is one answer of the status endpoint: the HTTP status and, for a 2xx answer, the vehicles.
type Status struct {
	HTTPStatus int
	Vehicles   []Vehicle
}

// Client fetches the status of every vehicle of the account (the interface the worker depends on; tests use a fake).
// A non-2xx answer returns its Status (HTTPStatus set, no vehicles) with an *HTTPError; a request that got no answer
// returns a zero Status and the transport error.
type Client interface {
	VehicleStatus(ctx context.Context) (Status, error)
}

// HTTPError is a non-2xx answer of the status endpoint.
type HTTPError struct{ Status int }

func (e *HTTPError) Error() string { return fmt.Sprintf("cartrack: API HTTP %d", e.Status) }

// Config configures the HTTP client.
type Config struct {
	// BaseURL is CARTRACK_API_BASE_URL (an origin, optionally with a path prefix: the local stack's WireMock is
	// http://mocks:8080/cartrack). Required.
	BaseURL string
	// Username and Password are CARTRACK_API_USERNAME and CARTRACK_API_PASSWORD (Basic auth). Both required.
	Username, Password string
	// Timeout bounds one fetch (default Timeout).
	Timeout time.Duration
	// HTTP is the client to use (default: http.Client with Timeout).
	HTTP *http.Client
}

// HTTP calls the Cartrack status endpoint.
type HTTP struct {
	url      string
	user     string
	password string
	timeout  time.Duration
	http     *http.Client
}

// ValidateBaseURL checks CARTRACK_API_BASE_URL: an absolute http(s) URL without credentials, query or fragment.
func ValidateBaseURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" ||
		u.User != nil {
		return errors.New("must be an absolute http(s) URL without credentials, query or fragment")
	}
	return nil
}

// ErrNoCredentials is New's error when the username or the password is blank.
var ErrNoCredentials = errors.New("cartrack: CARTRACK_API_USERNAME and CARTRACK_API_PASSWORD are required")

// New builds the client. It does no I/O.
func New(c Config) (*HTTP, error) {
	if err := ValidateBaseURL(c.BaseURL); err != nil {
		return nil, fmt.Errorf("cartrack: base URL %w", err)
	}
	if strings.TrimSpace(c.Username) == "" || c.Password == "" {
		return nil, ErrNoCredentials
	}
	if c.Timeout <= 0 {
		c.Timeout = Timeout
	}
	if c.HTTP == nil {
		c.HTTP = &http.Client{Timeout: c.Timeout}
	}
	return &HTTP{url: strings.TrimRight(strings.TrimSpace(c.BaseURL), "/"), user: c.Username,
		password: c.Password, timeout: c.Timeout, http: c.HTTP}, nil
}

func (h *HTTP) get(ctx context.Context, path string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.url+path, nil)
	if err != nil {
		return nil, errors.New("cartrack: cannot build the request")
	}
	req.SetBasicAuth(h.user, h.password)
	req.Header.Set("Accept", "application/json")
	res, err := h.http.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // the URL is configuration, not part of the message
		}
		return nil, fmt.Errorf("cartrack: request failed: %w", err)
	}
	return res, nil
}

// VehicleStatus fetches and parses the status of every vehicle (fetchCartrackVehicles). A non-2xx answer is an
// *HTTPError naming the status only ("cartrack: API HTTP 401"); a 2xx body that is not JSON is an error too. A body
// without a recognisable list has no vehicles, which is not an error.
func (h *HTTP) VehicleStatus(ctx context.Context) (Status, error) {
	ctx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	res, err := h.get(ctx, StatusPath)
	if err != nil {
		return Status{}, err
	}
	defer func() { _ = res.Body.Close() }()
	st := Status{HTTPStatus: res.StatusCode}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, maxBody))
		return st, &HTTPError{Status: res.StatusCode}
	}
	limited := &io.LimitedReader{R: res.Body, N: maxBody + 1}
	vehicles, err := readStatus(limited)
	if limited.N == 0 {
		return st, errors.New("cartrack: response too large")
	}
	if err != nil {
		return st, err
	}
	st.Vehicles = vehicles
	return st, nil
}

// Parse accepts either the bare status array or an object with a data array.
func Parse(body []byte) ([]Vehicle, error) {
	return readStatus(bytes.NewReader(body))
}

// Keep only the projected vehicles. Decoding the fleet into []map[string]any
// used to retain every nested object, the raw body and a string copy at once.
func readStatus(r io.Reader) ([]Vehicle, error) {
	dec := jsontext.NewDecoder(r, jsontext.AllowInvalidUTF8(true), jsontext.AllowDuplicateNames(true))
	var out []Vehicle
	var err error
	if dec.PeekKind() == '{' {
		err = readObject(dec, func(key string) error {
			if key != "data" {
				return dec.SkipValue()
			}
			var e error
			out, e = readVehicles(dec)
			return e
		})
	} else {
		out, err = readVehicles(dec)
	}
	// Read through EOF, including whitespace, so a truncated/oversize response
	// or a second JSON document can never publish a partial fleet.
	if err == nil {
		_, err = dec.ReadToken()
		if err == io.EOF {
			return out, nil
		}
	}
	return nil, errors.New("cartrack: response is not JSON")
}

func readVehicles(dec *jsontext.Decoder) ([]Vehicle, error) {
	if dec.PeekKind() != '[' {
		return nil, dec.SkipValue()
	}
	if _, err := dec.ReadToken(); err != nil {
		return nil, err
	}
	var out []Vehicle
	for dec.PeekKind() != ']' {
		var v Vehicle
		if err := readObject(dec, func(key string) error {
			switch key {
			case "location", "driver", "fuel":
				return readObject(dec, func(field string) error {
					return v.readField(dec, key, field)
				})
			default:
				return v.readField(dec, "", key)
			}
		}); err != nil {
			return nil, err
		}
		if v.VehicleID != "" {
			out = append(out, v)
		}
	}
	_, err := dec.ReadToken()
	return out, err
}

// Each visitor consumes exactly one value. The legacy sync ignores entries
// and optional nested fields of the wrong type.
func readObject(dec *jsontext.Decoder, visit func(string) error) error {
	if dec.PeekKind() != '{' {
		return dec.SkipValue()
	}
	if _, err := dec.ReadToken(); err != nil {
		return err
	}
	for dec.PeekKind() != '}' {
		key, err := dec.ReadToken()
		if err != nil {
			return err
		}
		if err := visit(key.String()); err != nil {
			return err
		}
	}
	_, err := dec.ReadToken()
	return err
}

func (v *Vehicle) readField(dec *jsontext.Decoder, parent, name string) error {
	switch dec.PeekKind() {
	case '[', '{':
		return dec.SkipValue()
	}
	t, err := dec.ReadToken()
	if err != nil {
		return err
	}
	switch parent {
	case "":
		switch name {
		case "vehicle_id":
			if t.Kind() == '"' || t.Kind() == '0' {
				v.VehicleID = strings.TrimSpace(t.String())
			}
		case "registration":
			v.Registration = text(t)
		case "speed":
			v.SpeedKmh = number(t)
		case "bearing":
			v.Heading = number(t)
		case "ignition":
			if t.Kind() == 't' || t.Kind() == 'f' {
				b := t.Bool()
				v.EngineOn = &b
			}
		case "event_ts":
			v.EventAt = eventTime(text(t))
		case "odometer":
			v.OdometerKm = number(t)
			if v.OdometerKm != nil {
				*v.OdometerKm /= 1000
			}
		}
	case "location":
		switch name {
		case "latitude":
			v.Lat = number(t)
		case "longitude":
			v.Lng = number(t)
		case "position_description":
			v.PositionDescription = text(t)
		}
	case "driver":
		switch name {
		case "first_name":
			v.DriverName = strings.TrimSpace(text(t) + " " + v.DriverName)
		case "last_name":
			v.DriverName = strings.TrimSpace(v.DriverName + " " + text(t))
		}
	case "fuel":
		switch name {
		case "level":
			v.FuelLevel = number(t)
		case "precentage_left":
			v.FuelPercentage = number(t)
		}
	}
	return nil
}

func number(t jsontext.Token) *float64 {
	if t.Kind() != '0' {
		return nil
	}
	f, err := t.Float()
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return &f
}

func text(t jsontext.Token) string {
	if t.Kind() != '"' {
		return ""
	}
	return CleanText(t.String())
}

// CleanText is a Cartrack string as the sync stores it: NUL removed (PostgreSQL text holds none, SQLSTATE 22021, and
// one such value would fail the whole sync transaction for every truck), every other C0 control and DEL replaced by a
// space, then trimmed. JSON decoding already replaced invalid UTF-8 by U+FFFD, so NUL is the one byte PostgreSQL would
// refuse.
func CleanText(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == 0:
			return -1
		case r < 0x20 || r == 0x7f:
			return ' '
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

// eventLayouts are the event_ts forms the API sends ("2026-03-06 10:18:26+07") and RFC 3339.
var eventLayouts = []string{"2006-01-02 15:04:05-07", "2006-01-02 15:04:05-07:00", "2006-01-02 15:04:05Z07:00",
	time.RFC3339Nano, "2006-01-02T15:04:05-07"}

// eventTime parses event_ts; a value without a zone or in another form is nil (the sync then stamps its own time, as
// the legacy sync did for a missing value).
func eventTime(v any) *time.Time {
	s, _ := v.(string)
	if s == "" {
		return nil
	}
	for _, l := range eventLayouts {
		if t, err := time.Parse(l, s); err == nil {
			u := t.UTC()
			return &u
		}
	}
	return nil
}
