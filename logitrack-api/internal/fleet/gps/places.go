package gps

import (
	"context"
	"math"
	"strings"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps/gpsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// One Bangkok day has at most 480 non-overlapping three-minute stops (R6).
const maxStops = 24 * 60 / 3
const stopRadiusM = 300 // R7, GPS_HISTORY.placeMaxM

type StopLocation struct {
	Lat *float64 `json:"lat"`
	Lng *float64 `json:"lng"`
}

// StopPlaces returns labels in input order. A missing match stays null so the
// map can display coordinates. Party names are only visible through caller RLS.
func (s *Service) StopPlaces(ctx context.Context, p *authz.Principal, stops []StopLocation) ([]*string, error) {
	if len(stops) == 0 || len(stops) > maxStops {
		return nil, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "stops", Reason: "invalid_length"})
	}
	params := gpsdb.StopPlacesParams{Lats: make([]float64, len(stops)), Lngs: make([]float64, len(stops)), RadiusM: stopRadiusM}
	for i, stop := range stops {
		if stop.Lat == nil || stop.Lng == nil || !(math.Abs(*stop.Lat) <= 90 && math.Abs(*stop.Lng) <= 180) {
			return nil, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "stops", Reason: "invalid_coordinates"})
		}
		params.Lats[i], params.Lngs[i] = *stop.Lat, *stop.Lng
	}
	out := make([]*string, len(stops))
	err := s.tx(ctx, p, func(q *gpsdb.Queries) error {
		rows, err := q.StopPlaces(ctx, params)
		if err != nil {
			return err
		}
		for i, r := range rows {
			// primaryHubLabelFromFirestoreData: ignore placeholders equal to the code.
			code := strings.TrimSpace(r.Code)
			for _, name := range [...]string{r.NameTh, r.NameEn, r.LinkedName} {
				if label := strings.TrimSpace(name); label != "" && label != code {
					out[i] = &label
					break
				}
			}
			if out[i] == nil && code != "" {
				out[i] = &code
			}
		}
		return nil
	})
	return out, err
}
