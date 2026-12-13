package locations

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/locations/locationsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/cartrack"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
)

// EventCounts records all outcomes, including provider duplicates and overlaps
// with previous polls. No vehicle identifiers or locations go into the job.
type EventCounts struct {
	Pages    int `json:"pages"`
	Read     int `json:"read"`
	Invalid  int `json:"invalid"`
	Unmapped int `json:"unmapped"`
	Added    int `json:"added"`
	Existing int `json:"existing"`
}

type EventProgress struct {
	EventCounts
	Through      time.Time `json:"through"`
	RepairBefore time.Time `json:"repairBefore"`
	Failed       bool      `json:"failed,omitempty"`
}

func optionalTenths(v *float64, bound float64) int16 {
	if n := tenths(v, bound); n != nil {
		return *n
	}
	return -1
}

// Compact column vectors make this one database round trip per page. The
// timestamp range is checked independently of the provider's ordering.
func eventColumns(events []cartrack.Vehicle, from, until time.Time) (locationsdb.AppendEventPageParams, error) {
	n := len(events)
	p := locationsdb.AppendEventPageParams{Ids: make([]string, 0, n), Times: make([]time.Time, 0, n),
		Lats: make([]int32, 0, n), Lngs: make([]int32, 0, n), Speeds: make([]int16, 0, n),
		Headings: make([]int16, 0, n), Ignitions: make([]int16, 0, n)}
	for i := range events {
		v := &events[i]
		if v.EventAt == nil || v.EventAt.Before(from) || !v.EventAt.Before(until) || v.VehicleID == "" {
			return p, errors.New("cartrack: invalid event identity or time range")
		}
		lat, lng, ok := coordinates(*v)
		if !ok {
			continue
		}
		p.Ids = append(p.Ids, v.VehicleID)
		p.Times = append(p.Times, v.EventAt.UTC())
		p.Lats = append(p.Lats, int32(math.Round(lat*1e7)))
		p.Lngs = append(p.Lngs, int32(math.Round(lng*1e7)))
		p.Speeds = append(p.Speeds, optionalTenths(v.SpeedKmh, 1000))
		p.Headings = append(p.Headings, optionalTenths(v.Heading, 360))
		ignition := int16(-1)
		if v.EngineOn != nil {
			ignition = 0
			if *v.EngineOn {
				ignition = 1
			}
		}
		p.Ignitions = append(p.Ignitions, ignition)
	}
	return p, nil
}

// EventReader is single-threaded. Pace the account-wide endpoint below its
// 60 requests/minute limit. Never hold a transaction during an HTTP call.
type EventReader struct {
	Pool   db.Beginner
	Client cartrack.EventClient
	next   time.Time
}

func (r *EventReader) page(ctx context.Context, from, until time.Time, page int) (cartrack.EventPage, error) {
	for attempt := 0; ; attempt++ {
		if wait := time.Until(r.next); wait > 0 {
			select {
			case <-ctx.Done():
				return cartrack.EventPage{}, ctx.Err()
			case <-time.After(wait):
			}
		}
		r.next = time.Now().Add(1200 * time.Millisecond)
		p, err := r.Client.Events(ctx, from, until, page)
		if err == nil || ctx.Err() != nil || attempt >= 3 {
			return p, err
		}
		wait := 2 * time.Second << attempt
		var he *cartrack.EventHTTPError
		if errors.As(err, &he) {
			if he.Status < 500 && he.Status != http.StatusTooManyRequests {
				return p, err
			}
			wait = max(wait, he.RetryAfter)
		}
		r.next = time.Now().Add(wait)
	}
}

// Import covers one fixed half-open range. A retry of any committed prefix is
// safe. Only advance a live checkpoint after the entire page set succeeds.
func (r *EventReader) Import(ctx context.Context, from, until time.Time, counts *EventCounts) error {
	total, pages, seen := 0, 1, 0
	for page := 1; page <= pages; page++ {
		p, err := r.page(ctx, from, until, page)
		if err != nil {
			return fmt.Errorf("events page %d: %w", page, err)
		}
		if page == 1 {
			total, pages = p.Total, p.Pages
		}
		if pages < 1 || total != p.Total || pages != p.Pages {
			return errors.New("cartrack: event pages changed during scan")
		}
		cols, err := eventColumns(p.Events, from, until)
		if err != nil {
			return err
		}
		var written locationsdb.AppendEventPageRow
		if len(cols.Ids) > 0 {
			err = db.WithSystem(ctx, r.Pool, nil, func(tx pgx.Tx) error {
				var e error
				written, e = locationsdb.New(tx).AppendEventPage(ctx, cols)
				return e
			})
			if err != nil {
				return fmt.Errorf("save event page: %w", err)
			}
		}
		seen += len(p.Events)
		counts.Pages++
		counts.Read += len(p.Events)
		counts.Invalid += len(p.Events) - len(cols.Ids)
		counts.Unmapped += len(cols.Ids) - int(written.Matched)
		counts.Added += int(written.Added)
		counts.Existing += int(written.Matched - written.Added)
	}
	if seen != total {
		return errors.New("cartrack: incomplete event range")
	}
	return nil
}

const eventHorizon = 30 * 24 * time.Hour

// Refresh the recent window on every slot, even after a long outage. Use the
// second request to catch up an older gap or revisit older hours for late data.
func (j *SyncJob) collectEvents(ctx context.Context, client cartrack.EventClient, now time.Time) *EventProgress {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	end := now.UTC().Truncate(time.Second)
	recent := end.Add(-15 * time.Minute)
	floor := end.Add(-eventHorizon)
	var prev locationsdb.LastEventProgressRow
	err := db.WithSystem(ctx, j.d.Pool, nil, func(tx pgx.Tx) error {
		var e error
		prev, e = locationsdb.New(tx).LastEventProgress(ctx)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil
		}
		return e
	})
	if err != nil {
		j.d.Log.Error().Msg("cartrack.sync: cannot load event checkpoint")
		return nil
	}
	prev.Through, prev.RepairBefore = prev.Through.UTC(), prev.RepairBefore.UTC()
	if prev.Through.IsZero() || prev.Through.After(end) {
		prev.Through = recent
	}
	if prev.Through.Before(floor) {
		prev.Through = floor
	}
	if prev.RepairBefore.Before(floor.Add(time.Hour)) || prev.RepairBefore.After(end) {
		prev.RepairBefore = recent
	}
	out := &EventProgress{Through: prev.Through, RepairBefore: prev.RepairBefore}
	r := EventReader{Pool: j.d.Pool, Client: client}
	if err = r.Import(ctx, recent, end, &out.EventCounts); err == nil {
		if prev.Through.Before(recent) {
			// Resume at the first unconfirmed second; bound each catch-up step.
			next := prev.Through.Add(6 * time.Hour)
			if next.After(recent) {
				next = recent
			}
			err = r.Import(ctx, prev.Through, next, &out.EventCounts)
			if err == nil {
				out.Through = next
				if next.Equal(recent) {
					out.Through = end
				}
			}
		} else {
			out.Through = end
			start := prev.RepairBefore.Add(-time.Hour)
			err = r.Import(ctx, start, prev.RepairBefore, &out.EventCounts)
			if err == nil {
				out.RepairBefore = start
			}
		}
	}
	if err != nil {
		out.Failed = true
		var he *cartrack.EventHTTPError
		code := 0
		if errors.As(err, &he) {
			code = he.Status
		}
		j.d.Log.Warn().Int("http_status", code).Int("pages", out.Pages).Msg("cartrack.sync: incomplete event scan, will resume")
	}
	return out
}
