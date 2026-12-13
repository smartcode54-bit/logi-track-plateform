package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"time"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/app"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/locations"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/cartrack"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/clock"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/config"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
)

// Use the worker's own environment and app role. A one-shot import neither
// starts queue consumers nor changes live vehicle markers or cron progress.
func runBackfill(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("cartrack-backfill", flag.ContinueOnError)
	fs.SetOutput(stderr)
	start := fs.String("from", "", "inclusive RFC3339 second (default 30 days before until)")
	end := fs.String("until", "", "exclusive RFC3339 second (default current second)")
	if err := fs.Parse(args); err != nil || fs.NArg() != 0 {
		return 2
	}
	now := time.Now().UTC().Truncate(time.Second)
	until := now
	var err error
	if *end != "" {
		until, err = time.Parse(time.RFC3339, *end)
	}
	if err != nil || until.After(now) || until.Nanosecond() != 0 {
		_, _ = fmt.Fprintln(stderr, "invalid until")
		return 2
	}
	from := until.Add(-30 * 24 * time.Hour)
	if *start != "" {
		from, err = time.Parse(time.RFC3339, *start)
	}
	if err != nil || !from.Before(until) || until.Sub(from) > 30*24*time.Hour || from.Nanosecond() != 0 {
		_, _ = fmt.Fprintln(stderr, "invalid from or range longer than 30 days")
		return 2
	}
	cfg, err := config.Load[struct {
		app.Cartrack
		DatabaseURL string `env:"DATABASE_URL,required"`
	}]()
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "missing worker configuration")
		return 1
	}
	c, err := cfg.CartrackClient()
	events, ok := c.(cartrack.EventClient)
	if err != nil || !ok {
		_, _ = fmt.Fprintln(stderr, "missing Cartrack configuration")
		return 1
	}
	pool, err := db.NewPool(ctx, cfg.DatabaseURL, "logitrack-cartrack-backfill", db.Options{MaxConns: 1})
	if err != nil {
		_, _ = fmt.Fprintln(stderr, "cannot connect to database")
		return 1
	}
	defer pool.Close()
	reader := locations.EventReader{Pool: pool, Client: events}
	enc := json.NewEncoder(stdout)
	for from.Before(until) {
		next := clock.MidnightOfCalendarDay(from.In(clock.Bangkok)).Add(24 * time.Hour)
		if next.After(until) {
			next = until
		}
		var counts locations.EventCounts
		if err := reader.Import(ctx, from, next, &counts); err != nil {
			_, _ = fmt.Fprintf(stderr, "import failed at %s: %v\n", from.Format(time.RFC3339), err)
			return 1
		}
		if err := enc.Encode(struct {
			From, Until time.Time
			locations.EventCounts
		}{from.In(clock.Bangkok), next.In(clock.Bangkok), counts}); err != nil {
			return 1
		}
		from = next
	}
	return 0
}
