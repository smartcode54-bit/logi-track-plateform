package gps

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps/gpsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// BatchLookback widens a day's read: a batch that starts shortly before midnight still carries points of the day
// (spec gps-route-history R3). The browser keeps only the points inside the day.
const BatchLookback = 10 * time.Minute

// Track is one stored batch of GET /v1/gps/tracks: the points in wire order, as the device sent them.
type Track struct {
	FirstAt           time.Time       `json:"firstAt"`
	LastAt            time.Time       `json:"lastAt"`
	Mode              string          `json:"mode"`
	TruckLicensePlate *string         `json:"truckLicensePlate"`
	Points            json.RawMessage `json:"points"`
}

// DayBounds is the instant range of a Bangkok calendar day yyyy-MM-dd.
func DayBounds(day string) (time.Time, time.Time, bool) {
	d, err := time.ParseInLocation(time.DateOnly, day, bangkok)
	if err != nil {
		return time.Time{}, time.Time{}, false
	}
	return d.UTC(), d.AddDate(0, 0, 1).UTC(), true
}

// Tracks is GET /v1/gps/tracks?truckId&date (fleet:view_gps_history): every batch recorded on the truck (truck_id
// frozen at ingest) whose first point falls between 10 minutes before the Bangkok day and its end, in time order,
// under the caller's RLS. The route (cleaning, gaps, distance, stops) is computed in the browser (ADR 0034 §5).
func (s *Service) Tracks(ctx context.Context, p *authz.Principal, truckID uuid.UUID, day string) ([]Track, error) {
	return s.History(ctx, p, truckID, day, "tracker")
}

// History chooses one source per day. Existing clients omit source and retain
// the original tracker-only result. Never add distances from two feeds.
func (s *Service) History(ctx context.Context, p *authz.Principal, truckID uuid.UUID, day, source string) ([]Track, error) {
	switch source {
	case "", "tracker", "cartrack", "auto":
	default:
		return nil, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "source", Reason: "invalid"})
	}
	from, to, ok := DayBounds(day)
	if !ok {
		return nil, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "date", Reason: "invalid"})
	}
	var out []Track
	err := s.tx(ctx, p, func(q *gpsdb.Queries) error {
		if source == "cartrack" {
			var err error
			out, err = cartrackDay(ctx, q, truckID, from, to)
			return err
		}
		rows, err := q.TruckTracks(ctx, gpsdb.TruckTracksParams{TruckID: &truckID, FromAt: from.Add(-BatchLookback), ToAt: to})
		if err != nil {
			return err
		}
		if source == "auto" && !slices.ContainsFunc(rows, func(r gpsdb.TruckTracksRow) bool { return !r.LastAt.Before(from) }) {
			out, err = cartrackDay(ctx, q, truckID, from, to)
			return err
		}
		out = make([]Track, len(rows))
		for i, r := range rows {
			out[i] = Track{FirstAt: r.FirstAt.UTC(), LastAt: r.LastAt.UTC(), Mode: r.Mode, TruckLicensePlate: r.TruckLicensePlate, Points: r.Points}
		}
		return nil
	})
	return out, err
}

// The same seven-element point tuple as the trackers. Keep nullable speed
// and heading, and use a single compact payload rather than a batch per fix.
func cartrackDay(ctx context.Context, q *gpsdb.Queries, truck uuid.UUID, from, to time.Time) ([]Track, error) {
	rows, err := q.CartrackHistory(ctx, gpsdb.CartrackHistoryParams{TruckID: truck, FromAt: from, ToAt: to})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return []Track{}, nil
	}
	var plate *string
	t, err := q.TruckOf(ctx, truck)
	if err == nil {
		plate = &t.LicensePlate
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	return []Track{{FirstAt: rows[0].RecordedAt.UTC(), LastAt: rows[len(rows)-1].RecordedAt.UTC(),
		TruckLicensePlate: plate, Mode: "snapshot", Points: cartrackPoints(rows)}}, nil
}

func cartrackPoints(rows []gpsdb.CartrackHistoryRow) json.RawMessage {
	b := make([]byte, 0, 2+len(rows)*64)
	b = append(b, '[')
	for i, r := range rows {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, '[')
		b = strconv.AppendFloat(b, float64(r.RecordedAt.UnixMicro())/1e6, 'f', -1, 64)
		b = strconv.AppendFloat(append(b, ','), float64(r.LatE7)/1e7, 'f', -1, 64)
		b = strconv.AppendFloat(append(b, ','), float64(r.LngE7)/1e7, 'f', -1, 64)
		for _, value := range []*int16{r.SpeedDkmh, r.HeadingDdeg} {
			b = append(b, ',')
			if value == nil {
				b = append(b, "null"...)
			} else {
				b = strconv.AppendFloat(b, float64(*value)/10, 'f', -1, 64)
			}
		}
		b = append(b, ",null,null]"...)
	}
	return append(b, ']')
}
