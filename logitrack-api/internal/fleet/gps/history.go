package gps

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps/gpsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// Track is one source's day of GET /v1/gps/tracks: every point in time order, as [t, lat, lng, spd, crs, hdop, sats].
// Mode names the source: "tracker" (our device, gps_fixes) or "snapshot" (Cartrack, cartrack_fixes).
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

// Tracks is GET /v1/gps/tracks?truckId&date (fleet:view_gps_history): the points recorded on the truck (truck_id frozen
// at ingest) in the Bangkok day, in time order, as the caller's tenant policies allow. The route (cleaning, gaps,
// distance, stops) is computed in the browser (ADR 0034 §5).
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
	err := mapDBError(db.WithPrincipal(ctx, s.pool, p, func(tx pgx.Tx) error {
		q := gpsdb.New(tx)
		var fixes []fix
		var err error
		if source != "cartrack" {
			if fixes, err = trackerFixes(ctx, tx, truckID, from, to); err != nil {
				return err
			}
		}
		mode := "tracker"
		if source == "cartrack" || source == "auto" && len(fixes) == 0 {
			if fixes, err = cartrackFixes(ctx, q, truckID, from, to); err != nil {
				return err
			}
			mode = "snapshot"
		}
		out, err = dayTrack(ctx, q, truckID, mode, fixes)
		return err
	}))
	return out, err
}

// fix is one stored point of either source; spd, crs, hdop and sats are NULL when unknown.
type fix struct {
	at                   time.Time
	lat, lng             int32
	spd, crs, hdop, sats *int16
}

// trackerFixes reads gps_fixes through gps_truck_fixes(), the tenant gate of a table without RLS (migration 0038);
// sqlc cannot type a table function, as driver_directory().
func trackerFixes(ctx context.Context, tx pgx.Tx, truck uuid.UUID, from, to time.Time) ([]fix, error) {
	rows, err := tx.Query(ctx, `SELECT recorded_at, lat_e7, lng_e7, speed_dkmh, heading_ddeg, hdop_x10, sats
		FROM gps_truck_fixes($1, $2, $3) ORDER BY recorded_at`, truck, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (fix, error) {
		var f fix
		err := r.Scan(&f.at, &f.lat, &f.lng, &f.spd, &f.crs, &f.hdop, &f.sats)
		return f, err
	})
}

// One sample per provider timestamp, ordered by device for deterministic ties.
func cartrackFixes(ctx context.Context, q *gpsdb.Queries, truck uuid.UUID, from, to time.Time) ([]fix, error) {
	rows, err := q.CartrackHistory(ctx, gpsdb.CartrackHistoryParams{TruckID: truck, FromAt: from, ToAt: to})
	if err != nil {
		return nil, err
	}
	out := make([]fix, len(rows))
	for i, r := range rows {
		out[i] = fix{at: r.RecordedAt, lat: r.LatE7, lng: r.LngE7, spd: r.SpeedDkmh, crs: r.HeadingDdeg}
	}
	return out, nil
}

// dayTrack is the day as one Track (none without a point), with the truck's current plate.
func dayTrack(ctx context.Context, q *gpsdb.Queries, truck uuid.UUID, mode string, fixes []fix) ([]Track, error) {
	if len(fixes) == 0 {
		return []Track{}, nil
	}
	var plate *string
	t, err := q.TruckOf(ctx, truck)
	if err == nil {
		plate = &t.LicensePlate
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	return []Track{{FirstAt: fixes[0].at.UTC(), LastAt: fixes[len(fixes)-1].at.UTC(), TruckLicensePlate: plate, Mode: mode,
		Points: encodeFixes(fixes)}}, nil
}

// encodeFixes writes the seven-element tuples of the trackers' wire contract in one buffer.
func encodeFixes(fixes []fix) json.RawMessage {
	b := make([]byte, 0, 2+len(fixes)*64)
	b = append(b, '[')
	for i, f := range fixes {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, '[')
		b = strconv.AppendFloat(b, float64(f.at.UnixMicro())/1e6, 'f', -1, 64)
		b = strconv.AppendFloat(append(b, ','), float64(f.lat)/1e7, 'f', -1, 64)
		b = strconv.AppendFloat(append(b, ','), float64(f.lng)/1e7, 'f', -1, 64)
		for _, v := range [...]struct {
			v *int16
			k float64
		}{{f.spd, 10}, {f.crs, 10}, {f.hdop, 10}, {f.sats, 1}} {
			b = append(b, ',')
			if v.v == nil {
				b = append(b, "null"...)
			} else {
				b = strconv.AppendFloat(b, float64(*v.v)/v.k, 'f', -1, 64)
			}
		}
		b = append(b, ']')
	}
	return append(b, ']')
}
