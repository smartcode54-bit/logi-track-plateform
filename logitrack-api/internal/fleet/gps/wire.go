package gps

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

// Payload v1 of the tracker upload (ADR 0033 §4, spec gps-tracker-telemetry-upload §4), as logitrack-firmware 0.5.x
// sends it: each point is a compact array [tUnixSec, lat, lng, speedKmh, courseDeg, hdop, sats]; hdop and sats are -1
// when the receiver did not report them. A port of main's functions/src/core/gpsTrack.ts: same limits, same reasons.
const (
	PayloadVersion       = 1
	MaxBatchesPerRequest = 40
	MaxPointsPerBatch    = 300
	// MaxBodyBytes caps the request body; the firmware keeps each request under 24 KB.
	MaxBodyBytes = 64 * 1024
	// MaxPointAge refuses points older than this: a device clock that far off is broken, not backlogged.
	MaxPointAge    = 30 * 24 * time.Hour
	MaxPointFuture = 5 * time.Minute
)

// Mode is the sampler mode of a batch: moving (a point every 2 s) or parked (one a minute).
type Mode string

const (
	Moving Mode = "moving"
	Parked Mode = "parked"
)

// Point is one fix; T is Unix seconds (UTC from the GNSS receiver), Spd km/h, Crs degrees.
type Point struct {
	T    int64
	Lat  float64
	Lng  float64
	Spd  float64
	Crs  float64
	HDOP *float64
	Sats *float64
}

// MarshalJSON keeps the wire order, so a stored batch is served as it came: [t, lat, lng, spd, crs, hdop, sats].
func (p Point) MarshalJSON() ([]byte, error) {
	return json.Marshal([]any{p.T, p.Lat, p.Lng, p.Spd, p.Crs, p.HDOP, p.Sats})
}

// Batch is one validated batch: at least one point, strictly increasing time.
type Batch struct {
	Mode   Mode
	Points []Point
}

// Status is the device status of payload v1; only these fields are kept, anything else is dropped.
type Status struct {
	Vbat           *float64 `json:"vbat"`
	VbatMin        *float64 `json:"vbatMin"`
	GPS            *float64 `json:"gps"`
	Net            *float64 `json:"net"`
	RSRP           *float64 `json:"rsrp"`
	ModemDrops     *float64 `json:"modemDrops"`
	Backlog        *float64 `json:"backlog"`
	DroppedBatches *float64 `json:"droppedBatches"`
	Mode           *Mode    `json:"mode"`
	UptimeS        *float64 `json:"uptimeS"`
	BootReason     *string  `json:"bootReason"`
}

// Body is the envelope of a request; Batches stay raw so one bad batch does not sink the request.
type Body struct {
	FW      string
	Status  Status
	Batches []any
}

func finite(v any) *float64 {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return &f
}

func shortString(v any, max int) *string {
	s, ok := v.(string)
	if !ok || s == "" {
		return nil
	}
	if r := []rune(s); len(r) > max {
		s = string(r[:max])
	}
	return &s
}

func modeOf(v any) *Mode {
	switch v {
	case string(Moving):
		m := Moving
		return &m
	case string(Parked):
		m := Parked
		return &m
	}
	return nil
}

// SanitizeStatus keeps the known fields of the device status: numbers stay numbers, anything else is null.
func SanitizeStatus(raw any) Status {
	s, _ := raw.(map[string]any)
	return Status{
		Vbat: finite(s["vbat"]), VbatMin: finite(s["vbatMin"]), GPS: finite(s["gps"]), Net: finite(s["net"]),
		RSRP: finite(s["rsrp"]), ModemDrops: finite(s["modemDrops"]), Backlog: finite(s["backlog"]),
		DroppedBatches: finite(s["droppedBatches"]), Mode: modeOf(s["mode"]), UptimeS: finite(s["uptimeS"]),
		BootReason: shortString(s["bootReason"], 64),
	}
}

// ParseBody checks the envelope only (version, shape, size limits); batches are checked by ValidateBatch.
func ParseBody(raw []byte) (Body, error) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return Body{}, fmt.Errorf("body must be a JSON object")
	}
	m, ok := v.(map[string]any)
	if !ok {
		return Body{}, fmt.Errorf("body must be a JSON object")
	}
	if ver, _ := m["v"].(float64); ver != PayloadVersion {
		return Body{}, fmt.Errorf("unsupported payload version %v", m["v"])
	}
	var batches []any
	if b, present := m["batches"]; present && b != nil {
		if batches, ok = b.([]any); !ok {
			return Body{}, fmt.Errorf("batches must be an array")
		}
	}
	if len(batches) > MaxBatchesPerRequest {
		return Body{}, fmt.Errorf("too many batches (%d > %d)", len(batches), MaxBatchesPerRequest)
	}
	fw := "unknown"
	if s := shortString(m["fw"], 64); s != nil {
		fw = *s
	}
	return Body{FW: fw, Status: SanitizeStatus(m["status"]), Batches: batches}, nil
}

func parsePoint(raw any, i int, now int64) (Point, error) {
	a, ok := raw.([]any)
	if !ok || len(a) < 5 {
		return Point{}, fmt.Errorf("point %d: expected [t,lat,lng,spd,crs,...]", i)
	}
	t := finite(a[0])
	if t == nil || *t != math.Trunc(*t) {
		return Point{}, fmt.Errorf("point %d: t must be integer seconds", i)
	}
	ts := int64(*t)
	if ts < now-int64(MaxPointAge/time.Second) {
		return Point{}, fmt.Errorf("point %d: t older than 30 days", i)
	}
	if ts > now+int64(MaxPointFuture/time.Second) {
		return Point{}, fmt.Errorf("point %d: t in the future", i)
	}
	lat, lng, spd, crs := finite(a[1]), finite(a[2]), finite(a[3]), finite(a[4])
	switch {
	case lat == nil || *lat < -90 || *lat > 90:
		return Point{}, fmt.Errorf("point %d: lat out of range", i)
	case lng == nil || *lng < -180 || *lng > 180:
		return Point{}, fmt.Errorf("point %d: lng out of range", i)
	case spd == nil || *spd < 0 || *spd > 400:
		return Point{}, fmt.Errorf("point %d: speed out of range", i)
	case crs == nil || *crs < 0 || *crs > 360:
		return Point{}, fmt.Errorf("point %d: course out of range", i)
	}
	p := Point{T: ts, Lat: *lat, Lng: *lng, Spd: *spd, Crs: *crs}
	// -1 (firmware: not reported) and anything negative is unknown.
	if len(a) > 5 {
		if h := finite(a[5]); h != nil && *h >= 0 {
			p.HDOP = h
		}
	}
	if len(a) > 6 {
		if n := finite(a[6]); n != nil && *n >= 0 {
			p.Sats = n
		}
	}
	return p, nil
}

// ValidateBatch checks one batch: 1..MaxPointsPerBatch points, strictly increasing time, every point in range. A
// missing or unknown mode is moving.
func ValidateBatch(raw any, now int64) (Batch, error) {
	m, ok := raw.(map[string]any)
	if !ok {
		return Batch{}, fmt.Errorf("batch must be an object")
	}
	mode := Moving
	if md := modeOf(m["mode"]); md != nil {
		mode = *md
	}
	pts, ok := m["pts"].([]any)
	if !ok || len(pts) == 0 {
		return Batch{}, fmt.Errorf("batch has no points")
	}
	if len(pts) > MaxPointsPerBatch {
		return Batch{}, fmt.Errorf("too many points (%d > %d)", len(pts), MaxPointsPerBatch)
	}
	out := Batch{Mode: mode, Points: make([]Point, 0, len(pts))}
	for i, r := range pts {
		p, err := parsePoint(r, i, now)
		if err != nil {
			return Batch{}, err
		}
		if n := len(out.Points); n > 0 && p.T <= out.Points[n-1].T {
			return Batch{}, fmt.Errorf("point %d: time not after the previous point", i)
		}
		out.Points = append(out.Points, p)
	}
	return out, nil
}

// TrackKey is the deterministic id of a batch: a retried upload of the same batch lands on the same row.
func TrackKey(imei string, tFirst int64) string { return fmt.Sprintf("%s_%d", imei, tFirst) }

var bangkok = time.FixedZone("Asia/Bangkok", 7*3600) // Thailand has no DST

// BangkokDate is the Bangkok calendar day of a Unix-seconds instant, as a date at UTC midnight.
func BangkokDate(t int64) time.Time {
	d := time.Unix(t, 0).In(bangkok)
	return time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, time.UTC)
}

var imeiShape = regexp.MustCompile(`^[0-9]{15}$`)

// ValidIMEI is 15 digits with a Luhn check digit.
func ValidIMEI(s string) bool {
	if !imeiShape.MatchString(s) {
		return false
	}
	sum := 0
	for i := range 15 {
		d := int(s[i] - '0')
		if i%2 == 1 {
			if d *= 2; d > 9 {
				d -= 9
			}
		}
		sum += d
	}
	return sum%10 == 0
}

// HashKey is sha256 of the device key, the only form the platform keeps.
func HashKey(key string) []byte {
	h := sha256.Sum256([]byte(key))
	return h[:]
}

// NewKey is 32 random bytes, base64url without padding (43 characters): shown to the admin once, never stored.
func NewKey() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// KeyMatches compares a presented key with the stored hash in constant time; no stored hash never matches.
func KeyMatches(stored []byte, key string) bool {
	return len(stored) == sha256.Size && subtle.ConstantTimeCompare(stored, HashKey(key)) == 1
}

var bearer = regexp.MustCompile(`(?i)^Bearer\s+(\S{16,256})$`)

// ParseBearer is the key of "Bearer <key>", or "".
func ParseBearer(header string) string {
	m := bearer.FindStringSubmatch(strings.TrimSpace(header))
	if m == nil {
		return ""
	}
	return m[1]
}
