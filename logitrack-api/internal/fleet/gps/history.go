package gps

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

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
	from, to, ok := DayBounds(day)
	if !ok {
		return nil, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "date", Reason: "invalid"})
	}
	var out []Track
	err := s.tx(ctx, p, func(q *gpsdb.Queries) error {
		rows, err := q.TruckTracks(ctx, gpsdb.TruckTracksParams{TruckID: &truckID, FromAt: from.Add(-BatchLookback), ToAt: to})
		out = make([]Track, len(rows))
		for i, r := range rows {
			out[i] = Track{FirstAt: r.FirstAt.UTC(), LastAt: r.LastAt.UTC(), Mode: r.Mode, TruckLicensePlate: r.TruckLicensePlate, Points: r.Points}
		}
		return err
	})
	return out, err
}
