package compute

import (
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/clock"
)

// r16 is the identity of a standby rate, the tie-break between standby rates
// with the same effective instant: migrated rows first, by legacy document id
// (the order the legacy engine saw them in; UNVERIFIED: Firestore returned
// query results by document id), then rows created in Go by created_at and id
// (uuidv7, time-ordered). The first in this order wins. Standby rates are
// edited in place, not announced, so they keep this order (ADR 0009 §9);
// rate cards and fuel rounds follow announcementNewestFirst.
type r16 struct {
	legacyDocID string
	createdAt   time.Time
	id          string
}

// before reports whether o sorts before p in the r16 order. Strings compare
// by bytes, as Firestore orders document ids; never by a database collation.
func (o r16) before(p r16) bool {
	switch {
	case o.legacyDocID != "" && p.legacyDocID == "":
		return true
	case o.legacyDocID == "" && p.legacyDocID != "":
		return false
	case o.legacyDocID != p.legacyDocID:
		return o.legacyDocID < p.legacyDocID
	case !o.createdAt.Equal(p.createdAt):
		return o.createdAt.Before(p.createdAt)
	}
	return o.id < p.id
}

// announcement is what orders the announcement rows of one route (rate cards)
// or one party (fuel rounds): R16 as main runs it since 2026-11-16
// (compareAnnouncementsNewestFirst, ADR 0009 §9).
type announcement struct {
	effectiveFrom time.Time
	recordedMs    int64  // write time; 0 = unknown
	id            string // legacy document id, else the PostgreSQL id
}

// importIDMs is the write time an import id carries (rc_<ms> / manual_<ms>), else 0.
var importIDMs = regexp.MustCompile(`_(\d{12,})$`)

// recordedMs is the write time of an announcement (announcementRecordedMs): the
// first present instant of times, else the ms suffix of importID, else 0.
func recordedMs(importID string, times ...time.Time) int64 {
	for _, t := range times {
		if ms := t.UnixMilli(); !t.IsZero() && ms > 0 {
			return ms
		}
	}
	if m := importIDMs.FindStringSubmatch(importID); m != nil {
		ms, _ := strconv.ParseInt(m[1], 10, 64)
		return ms
	}
	return 0
}

// newestFirst orders announcements: the later Bangkok effective DAY first (the
// granularity of IsEffectiveOn), then the later write (a same-day re-import
// corrects the day), then the greater id so a full tie breaks the same way in
// every reader.
func (a announcement) newestFirst(b announcement) int {
	if da, db := clock.DateString(a.effectiveFrom), clock.DateString(b.effectiveFrom); da != db {
		if da < db {
			return 1
		}
		return -1
	}
	if a.recordedMs != b.recordedMs {
		if a.recordedMs < b.recordedMs {
			return 1
		}
		return -1
	}
	switch {
	case a.id < b.id:
		return 1
	case a.id > b.id:
		return -1
	}
	return 0
}

// selectAnnouncement picks, among candidates, the newest effective on or
// before bill in the newestFirst order, or, when every candidate starts after
// bill and oldest is set, the earliest effective day's newest row.
func selectAnnouncement[T any](cands []T, key func(T) announcement, bill time.Time, oldest bool) (T, bool) {
	var zero T
	cmp := func(a, b T) int { return key(a).newestFirst(key(b)) }
	var effective []T
	for _, c := range cands {
		if IsEffectiveOn(key(c).effectiveFrom, bill) {
			effective = append(effective, c)
		}
	}
	if len(effective) > 0 {
		return slices.MinFunc(effective, cmp), true
	}
	if !oldest || len(cands) == 0 {
		return zero, false
	}
	first := clock.DateString(key(slices.MinFunc(cands, func(a, b T) int {
		return -key(a).newestFirst(key(b))
	})).effectiveFrom)
	var day []T
	for _, c := range cands {
		if clock.DateString(key(c).effectiveFrom) == first {
			day = append(day, c)
		}
	}
	return slices.MinFunc(day, cmp), true
}

// RateEntry is one customer_rate_entries row (a route rate card, void only).
type RateEntry struct {
	ID              string
	LegacyDocID     string    // legacy_doc_id; "" for rows created in Go
	CreatedAt       time.Time // created_at
	PartyID         string    // billing_party_id
	ImportID        string    // import_id
	HubCode         string    // hub_code, ExtractHubID form
	DestinationCode string    // destination_code, NormalizeDestinationCode form
	VehicleClass    string    // vehicle_class, folded at lookup
	RateTHB         float64
	EffectiveFrom   time.Time   // effective_from_at
	JobCategory     JobCategory // "" is PRIMARY
	Voided          bool
	ImportedAt      time.Time  // imported_at; zero = NULL. The write time, else CreatedAt (R16)
	PriceBasis      PriceBasis // price_basis; "" is final
}

// FuelAdjustment is one customer_fuel_rate_adjustments row (a fuel round,
// void only). Fuel is customer-level and has no oldest fallback.
type FuelAdjustment struct {
	ID                    string
	LegacyDocID           string
	CreatedAt             time.Time
	PartyID               string
	EffectiveFrom         time.Time
	RateMultiplier        float64
	AddTHBPerTrip         float64
	ReferenceFuelPriceTHB *float64 // reference_fuel_price_thb; the band derives from it
	Voided                bool
	PricingModel          FuelPricingModel // pricing_model; "" is a multiplier/add round
	BandStep              *int             // band_step, frozen at announcement (0 = the base band)
	BandStepParams        *BandStepParams  // band_step_* terms copied onto the round
}

// StandbyRate is one standby_rate_entries row: a fixed price per standby
// event. Rows with voided_at set are never selected (R20).
type StandbyRate struct {
	ID            string
	LegacyDocID   string
	CreatedAt     time.Time
	PartyID       string
	RateTHB       float64
	EffectiveFrom time.Time
	Voided        bool // voided_at IS NOT NULL
}

// RecordedMs is the write time R16 orders a day's rate cards by
// (announcementRecordedMs): imported_at, else created_at, else the ms of an
// rc_<ms> / manual_<ms> import id, else 0.
func (e RateEntry) RecordedMs() int64 { return recordedMs(e.ImportID, e.ImportedAt, e.CreatedAt) }

// announcement is the R16 key of a rate card.
func (e RateEntry) announcement() announcement {
	return announcement{e.EffectiveFrom, e.RecordedMs(), orID(e.LegacyDocID, e.ID)}
}

// announcement is the R16 key of a fuel round: written at created_at.
func (a FuelAdjustment) announcement() announcement {
	return announcement{a.EffectiveFrom, recordedMs("", a.CreatedAt), orID(a.LegacyDocID, a.ID)}
}

// orID is the id main compares: the Firestore document id of a migrated row.
func orID(legacy, id string) string {
	if legacy != "" {
		return legacy
	}
	return id
}

// ordered picks, among candidates, the newest effective on or before bill
// (newest instant first, r16 order between equal instants; standby only) or — when every
// candidate starts after bill and oldest is set — the oldest one. Instants
// compare in whole milliseconds, as the legacy effectiveFromMs did.
func ordered[T any](cands []T, at func(T) time.Time, ord func(T) r16, bill time.Time, oldest bool) (T, bool) {
	var zero T
	if len(cands) == 0 {
		return zero, false
	}
	cmp := func(desc bool) func(a, b T) int {
		return func(a, b T) int {
			am, bm := at(a).UnixMilli(), at(b).UnixMilli()
			if am != bm {
				if (am > bm) == desc {
					return -1
				}
				return 1
			}
			if ord(a).before(ord(b)) {
				return -1
			}
			if ord(b).before(ord(a)) {
				return 1
			}
			return 0
		}
	}
	effective := make([]T, 0, len(cands))
	for _, c := range cands {
		if IsEffectiveOn(at(c), bill) {
			effective = append(effective, c)
		}
	}
	if len(effective) > 0 {
		slices.SortStableFunc(effective, cmp(true))
		return effective[0], true
	}
	if !oldest {
		return zero, false
	}
	all := slices.Clone(cands)
	slices.SortStableFunc(all, cmp(false))
	return all[0], true
}

// SelectRateEntry picks the rate card of a route (selectBillingRateEntry,
// billingCompute.ts:274-304): non-voided rows of the party, hub, destination,
// folded vehicle class and job category; among those effective on or before
// the bill's Bangkok day the newest, else — the trip predates every card —
// the earliest day's. Between rows of one effective day the row written last
// wins (R16, ADR 0009 §9: a same-day re-import corrects the day). A blank
// class matches nothing (R15).
func SelectRateEntry(party, hub, destination, vehicleClass string, bill time.Time, entries []RateEntry, cat JobCategory) (RateEntry, bool) {
	class, ok := FoldVehicleClass(vehicleClass)
	if !ok {
		return RateEntry{}, false
	}
	if cat == "" {
		cat = Primary
	}
	var cands []RateEntry
	for _, e := range entries {
		if e.Voided || e.PartyID != party || e.HubCode != hub || e.DestinationCode != destination {
			continue
		}
		if ec, ok := FoldVehicleClass(e.VehicleClass); !ok || ec != class {
			continue
		}
		if RateJobCategory(string(e.JobCategory)) != cat {
			continue
		}
		cands = append(cands, e)
	}
	return selectAnnouncement(cands, RateEntry.announcement, bill, true)
}

// SelectFuelAdjustment picks the party's fuel round for a bill date
// (selectFuelAdjustmentForBillingDate, billingCompute.ts:306-320): the newest
// non-voided adjustment effective on or before the bill's Bangkok day, the
// last written of a day (R16), else none (multiplier 1, add 0). There is no
// oldest fallback.
func SelectFuelAdjustment(party string, bill time.Time, adjustments []FuelAdjustment) (FuelAdjustment, bool) {
	var cands []FuelAdjustment
	for _, a := range adjustments {
		if !a.Voided && a.PartyID == party {
			cands = append(cands, a)
		}
	}
	return selectAnnouncement(cands, FuelAdjustment.announcement, bill, false)
}

// SelectStandbyRate picks the party's standby rate (selectStandbyRateEntry,
// billingCompute.ts:553-568): the newest effective on or before the bill's
// Bangkok day, else the OLDEST; voided rows never (R20), the r16 order
// between equal instants.
func SelectStandbyRate(party string, bill time.Time, rates []StandbyRate) (StandbyRate, bool) {
	var cands []StandbyRate
	for _, r := range rates {
		if !r.Voided && r.PartyID == party {
			cands = append(cands, r)
		}
	}
	return ordered(cands,
		func(r StandbyRate) time.Time { return r.EffectiveFrom },
		func(r StandbyRate) r16 { return r16{r.LegacyDocID, r.CreatedAt, r.ID} },
		bill, true)
}
