package cartrack

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/clock"
)

// Events covers the fleet. Windows are half-open whole seconds in the caller,
// while the Thai REST API accepts inclusive local times up to 24 hours apart.
const EventsPath = "/rest/vehicles/events"
const PageSize = 1000

type EventPage struct {
	Events       []Vehicle
	Pages, Total int
}
type EventClient interface {
	Events(ctx context.Context, from, until time.Time, page int) (EventPage, error)
}

type EventHTTPError struct {
	HTTPError
	RetryAfter time.Duration
}

func (h *HTTP) Events(ctx context.Context, from, until time.Time, page int) (EventPage, error) {
	if page < 1 || !from.Before(until) || until.Sub(from) > 24*time.Hour || from.Nanosecond() != 0 || until.Nanosecond() != 0 {
		return EventPage{}, errors.New("cartrack: invalid events window")
	}
	q := url.Values{
		"start_timestamp": {from.In(clock.Bangkok).Format(time.DateTime)},
		"end_timestamp":   {until.Add(-time.Second).In(clock.Bangkok).Format(time.DateTime)},
		"limit":           {strconv.Itoa(PageSize)}, "page": {strconv.Itoa(page)},
	}
	ctx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	res, err := h.get(ctx, EventsPath+"?"+strings.ReplaceAll(q.Encode(), "+", "%20"))
	if err != nil {
		return EventPage{}, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		n, _ := strconv.ParseUint(res.Header.Get("Retry-After"), 10, 31)
		return EventPage{}, &EventHTTPError{HTTPError{Status: res.StatusCode}, time.Duration(n) * time.Second}
	}
	return parseEvents(res.Body, page)
}

var errEvents = errors.New("cartrack: invalid or incomplete events page")

// Decode only the seven fields used by history. Discard addresses, driver
// details and telemetry as they arrive. Do not retain the full JSON document.
func parseEvents(r io.Reader, page int) (EventPage, error) {
	limited := &io.LimitedReader{R: r, N: maxBody + 1}
	dec := jsontext.NewDecoder(limited)
	var p EventPage
	var current, per int
	p.Total, p.Pages = -1, -1
	err := readObject(dec, func(key string) error {
		switch key {
		case "meta":
			return readObject(dec, func(field string) error {
				var dst *int
				switch field {
				case "current_page":
					dst = &current
				case "last_page":
					dst = &p.Pages
				case "per_page":
					dst = &per
				case "total":
					dst = &p.Total
				default:
					return dec.SkipValue()
				}
				tok, e := dec.ReadToken()
				if e != nil || tok.Kind() != '0' {
					return errEvents
				}
				n, e := strconv.ParseUint(tok.String(), 10, 31)
				if e != nil {
					return errEvents
				}
				*dst = int(n)
				return nil
			})
		case "data":
			if dec.PeekKind() != '[' {
				return errEvents
			}
			if _, e := dec.ReadToken(); e != nil {
				return e
			}
			p.Events = make([]Vehicle, 0, 32)
			for dec.PeekKind() != ']' {
				if len(p.Events) >= PageSize || dec.PeekKind() != '{' {
					return errEvents
				}
				var v Vehicle
				e := readObject(dec, func(field string) error {
					switch field {
					case "vehicle_id", "event_ts", "speed", "bearing", "ignition":
						return v.readField(dec, "", field)
					case "latitude", "longitude":
						return v.readField(dec, "location", field)
					default:
						return dec.SkipValue()
					}
				})
				if e != nil || v.VehicleID == "" || v.EventAt == nil {
					return errEvents
				}
				p.Events = append(p.Events, v)
			}
			_, e := dec.ReadToken()
			return e
		default:
			return dec.SkipValue()
		}
	})
	if err != nil {
		return EventPage{}, errEvents
	}
	if _, e := dec.ReadToken(); e != io.EOF || limited.N == 0 || p.Events == nil || current != page || per < 1 || per > PageSize || p.Total < 0 {
		return EventPage{}, errEvents
	}
	if p.Total == 0 && p.Pages == 0 {
		p.Pages = 1
	}
	if p.Pages != max(1, (p.Total+per-1)/per) || page > p.Pages || len(p.Events) != min(per, p.Total-(page-1)*per) {
		return EventPage{}, errEvents
	}
	return p, nil
}
