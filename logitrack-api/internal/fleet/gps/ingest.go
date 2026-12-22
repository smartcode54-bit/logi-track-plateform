package gps

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps/gpsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
)

// Rejected is one batch the ingest refused, by its index in the request.
type Rejected struct {
	Index  int    `json:"index"`
	Reason string `json:"reason"`
}

// IngestResult is the 200 answer of the ingest: the device drops every batch of the request from its queue (accepted
// and rejected alike), so a 200 is only sent once every batch was handled.
type IngestResult struct {
	OK         bool       `json:"ok"`
	Accepted   []string   `json:"accepted"`
	Rejected   []Rejected `json:"rejected"`
	ServerTime int64      `json:"serverTime"`
}

// Ingest refusals the handler maps to the device's status codes (R6 of the spec: 401/403 stop the device's uploads,
// 400 drops the request's batches, anything else is retried).
var (
	ErrUnauthorized   = errors.New("gps: unknown device or wrong key")
	ErrDeviceDisabled = errors.New("gps: device disabled")
)

// BadRequest is an envelope the ingest refuses as a whole (400).
type BadRequest struct{ Reason string }

func (e *BadRequest) Error() string { return e.Reason }

// Ingest handles one upload of device imei presenting key: auth (ErrUnauthorized / ErrDeviceDisabled), the envelope
// (*BadRequest), then each batch on its own — the points of a valid one are gps_fixes rows (a retried batch is accepted
// again without a second row), an invalid one is listed in Rejected — and the device row: last seen, firmware, status
// and the live marker, moved only forward in time. Everything runs in one system transaction: a write failure rolls back
// and the device retries the whole request.
func (s *Service) Ingest(ctx context.Context, imei, key string, body []byte) (*IngestResult, error) {
	nowT := s.now()
	now := nowT.Unix()
	out := &IngestResult{OK: true, Accepted: []string{}, Rejected: []Rejected{}, ServerTime: now}
	err := db.WithSystem(ctx, s.pool, nil, func(tx pgx.Tx) error {
		q := gpsdb.New(tx)
		dev, err := q.IngestDevice(ctx, imei)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrUnauthorized
		}
		if err != nil {
			return err
		}
		if !KeyMatches(dev.KeyHash, key) {
			return ErrUnauthorized
		}
		if dev.Status == StatusDisabled {
			return ErrDeviceDisabled
		}
		b, err := ParseBody(body)
		if err != nil {
			return &BadRequest{Reason: err.Error()}
		}
		var fixes Fixes
		var newest *Point
		var newestMode Mode
		for i, raw := range b.Batches {
			batch, err := ValidateBatch(raw, now)
			if err != nil {
				out.Rejected = append(out.Rejected, Rejected{Index: i, Reason: err.Error()})
				continue
			}
			for _, p := range batch.Points {
				fixes.Add(p)
			}
			last := batch.Points[len(batch.Points)-1]
			out.Accepted = append(out.Accepted, TrackKey(imei, batch.Points[0].T))
			if newest == nil || last.T > newest.T {
				newest, newestMode = &last, batch.Mode
			}
		}
		if err := InsertFixes(ctx, q, dev.ID, dev.TenantID, dev.TruckID, nil, fixes); err != nil {
			return err
		}
		status, err := json.Marshal(b.Status)
		if err != nil {
			return err
		}
		touch := gpsdb.TouchDeviceParams{ID: dev.ID, FwVersion: &b.FW, LastStatus: status}
		if newest != nil {
			at := time.Unix(newest.T, 0).UTC()
			// No ignition line yet: moving stands in for engine on (ADR 0033).
			moving := newestMode == Moving
			touch.PointAt, touch.Lat, touch.Lng, touch.Moving = &at, &newest.Lat, &newest.Lng, &moving
			touch.SpeedKmh, touch.Heading = ptr(math.Round(newest.Spd*10)/10), ptr(math.Round(newest.Crs*10)/10)
		}
		return q.TouchDevice(ctx, touch)
	})
	if err != nil {
		return nil, err
	}
	if len(out.Rejected) > 0 {
		s.log.Warn().Str("imei", imei).Interface("rejected", out.Rejected).Msg("gps ingest: rejected batches")
	}
	return out, nil
}

// InsertFixes stores the points of one device (ingest and ETL): tenant and truck frozen as given, received now unless
// receivedAt is set. A point already stored for the device at the same second is kept as it is.
func InsertFixes(ctx context.Context, q *gpsdb.Queries, device, tenant uuid.UUID, truck *uuid.UUID, receivedAt *time.Time, f Fixes) error {
	if len(f.At) == 0 {
		return nil
	}
	return q.InsertFixes(ctx, gpsdb.InsertFixesParams{DeviceID: device, TenantID: tenant, TruckID: truck, ReceivedAt: receivedAt,
		RecordedAt: f.At, LatE7: f.Lat, LngE7: f.Lng, SpeedDkmh: f.Spd, HeadingDdeg: f.Crs, HdopX10: f.HDOP, Sats: f.Sats})
}

func ptr[T any](v T) *T { return &v }
