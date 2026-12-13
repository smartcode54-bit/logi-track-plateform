package gps

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"math"
	"regexp"
	"strconv"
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
	return p.appendJSON(make([]byte, 0, 60))
}

// Append directly to one buffer per batch. Boxing every field into []any and
// running json.Marshal per fix dominates the cost of a full backlog upload.
func (p Point) appendJSON(dst []byte) ([]byte, error) {
	dst = strconv.AppendInt(append(dst, '['), p.T, 10)
	for _, v := range [...]*float64{&p.Lat, &p.Lng, &p.Spd, &p.Crs, p.HDOP, p.Sats} {
		dst = append(dst, ',')
		switch {
		case v == nil:
			dst = append(dst, "null"...)
		case math.IsNaN(*v) || math.IsInf(*v, 0):
			return nil, fmt.Errorf("non-finite GPS value")
		default:
			dst = strconv.AppendFloat(dst, *v, 'g', -1, 64)
		}
	}
	return append(dst, ']'), nil
}

func marshalPoints(points []Point) ([]byte, error) {
	buf := make([]byte, 1, len(points)*60+2)
	buf[0] = '['
	for i, p := range points {
		if i > 0 {
			buf = append(buf, ',')
		}
		var err error
		buf, err = p.appendJSON(buf)
		if err != nil {
			return nil, err
		}
	}
	return append(buf, ']'), nil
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
	Batches []jsontext.Value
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

// Even a 64 KiB request can contain thousands of tiny values. Stop retaining
// them at the envelope limit while still checking the complete document.
type batchList struct {
	values []jsontext.Value
	count  int
}

func (l *batchList) UnmarshalJSONFrom(dec *jsontext.Decoder) error {
	*l = batchList{}
	switch dec.PeekKind() {
	case 'n':
		return dec.SkipValue()
	case '[':
		if _, err := dec.ReadToken(); err != nil {
			return err
		}
	default:
		l.count = -1
		return dec.SkipValue()
	}
	for dec.PeekKind() != ']' {
		raw, err := dec.ReadValue()
		if err != nil {
			return err
		}
		l.count++
		if l.count <= MaxBatchesPerRequest {
			l.values = append(l.values, raw.Clone())
		}
	}
	_, err := dec.ReadToken()
	return err
}

// ParseBody checks the envelope only (version, shape, size limits); batches are checked by ValidateBatch.
func ParseBody(raw []byte) (Body, error) {
	var env struct {
		Version any       `json:"v"`
		FW      any       `json:"fw"`
		Status  any       `json:"status"`
		Batches batchList `json:"batches"`
	}
	if jsontext.Value(raw).Kind() != '{' || json.Unmarshal(raw, &env, jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true)) != nil {
		return Body{}, fmt.Errorf("body must be a JSON object")
	}
	if ver, _ := env.Version.(float64); ver != PayloadVersion {
		return Body{}, fmt.Errorf("unsupported payload version %v", env.Version)
	}
	if env.Batches.count < 0 {
		return Body{}, fmt.Errorf("batches must be an array")
	}
	if env.Batches.count > MaxBatchesPerRequest {
		return Body{}, fmt.Errorf("too many batches (%d > %d)", env.Batches.count, MaxBatchesPerRequest)
	}
	fw := "unknown"
	if s := shortString(env.FW, 64); s != nil {
		fw = *s
	}
	return Body{FW: fw, Status: SanitizeStatus(env.Status), Batches: env.Batches.values}, nil
}

// Decode a compact point without building a tree of boxed numbers. A missing
// or non-numeric field is invalid for the first five columns and unknown for
// the two optional readings. Ignore any extra columns from newer devices.
func readPoint(dec *jsontext.Decoder, i int, now int64) (Point, error) {
	if dec.PeekKind() != '[' {
		return Point{}, fmt.Errorf("point %d: expected [t,lat,lng,spd,crs,...]", i)
	}
	if _, err := dec.ReadToken(); err != nil {
		return Point{}, err
	}
	var a [7]float64
	n := 0
	for dec.PeekKind() != ']' {
		if n >= len(a) || dec.PeekKind() != '0' {
			if err := dec.SkipValue(); err != nil {
				return Point{}, err
			}
			if n < len(a) {
				a[n] = math.NaN()
			}
		} else {
			token, err := dec.ReadToken()
			if err != nil {
				return Point{}, err
			}
			if a[n], err = token.Float(); err != nil {
				a[n] = math.NaN()
			}
		}
		n++
	}
	if _, err := dec.ReadToken(); err != nil {
		return Point{}, err
	}
	if n < 5 {
		return Point{}, fmt.Errorf("point %d: expected [t,lat,lng,spd,crs,...]", i)
	}
	if a[0] != math.Trunc(a[0]) {
		return Point{}, fmt.Errorf("point %d: t must be integer seconds", i)
	}
	p := Point{T: int64(a[0]), Lat: a[1], Lng: a[2], Spd: a[3], Crs: a[4]}
	switch {
	case p.T < now-int64(MaxPointAge/time.Second):
		return Point{}, fmt.Errorf("point %d: t older than 30 days", i)
	case p.T > now+int64(MaxPointFuture/time.Second):
		return Point{}, fmt.Errorf("point %d: t in the future", i)
	case !(p.Lat >= -90 && p.Lat <= 90):
		return Point{}, fmt.Errorf("point %d: lat out of range", i)
	case !(p.Lng >= -180 && p.Lng <= 180):
		return Point{}, fmt.Errorf("point %d: lng out of range", i)
	case !(p.Spd >= 0 && p.Spd <= 400):
		return Point{}, fmt.Errorf("point %d: speed out of range", i)
	case !(p.Crs >= 0 && p.Crs <= 360):
		return Point{}, fmt.Errorf("point %d: course out of range", i)
	}
	if n > 5 && a[5] >= 0 {
		p.HDOP = ptr(a[5])
	}
	if n > 6 && a[6] >= 0 {
		p.Sats = ptr(a[6])
	}
	return p, nil
}

type pointList struct {
	now    int64
	points []Point
}

func (l *pointList) UnmarshalJSONFrom(dec *jsontext.Decoder) error {
	l.points = nil
	if dec.PeekKind() != '[' {
		return dec.SkipValue()
	}
	if _, err := dec.ReadToken(); err != nil {
		return err
	}
	// A normal moving batch contains 15 points. Stop allocating at the
	// per-batch limit even for maliciously long arrays.
	l.points = make([]Point, 0, 15)
	for dec.PeekKind() != ']' {
		i := len(l.points)
		if i == MaxPointsPerBatch {
			return fmt.Errorf("too many points (maximum %d)", MaxPointsPerBatch)
		}
		p, err := readPoint(dec, i, l.now)
		if err != nil {
			return err
		}
		if i > 0 && p.T <= l.points[i-1].T {
			return fmt.Errorf("point %d: time not after the previous point", i)
		}
		l.points = append(l.points, p)
	}
	_, err := dec.ReadToken()
	return err
}

// ValidateBatch checks one batch independently, preserving partial acceptance.
func ValidateBatch(raw jsontext.Value, now int64) (Batch, error) {
	if raw.Kind() != '{' {
		return Batch{}, fmt.Errorf("batch must be an object")
	}
	var wire struct {
		Mode   any       `json:"mode"`
		Points pointList `json:"pts"`
	}
	wire.Points.now = now
	if err := json.Unmarshal(raw, &wire, jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true)); err != nil {
		// Keep the device's rejection reason independent of decoder type
		// names and JSON paths added by encoding/json/v2.
		if e, ok := err.(*json.SemanticError); ok && e.Err != nil {
			return Batch{}, e.Err
		}
		return Batch{}, fmt.Errorf("invalid batch")
	}
	if len(wire.Points.points) == 0 {
		return Batch{}, fmt.Errorf("batch has no points")
	}
	mode := Moving
	if md := modeOf(wire.Mode); md != nil {
		mode = *md
	}
	return Batch{Mode: mode, Points: wire.Points.points}, nil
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
