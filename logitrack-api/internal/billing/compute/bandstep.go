package compute

import (
	"math"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/jsmath"
)

// PriceBasis is what a rate card's price means (ADR 0032, main's ADR 0029).
// "" is the legacy final price: fuel is already in it, and only a
// multiplier/add round may move it.
type PriceBasis string

const (
	// BasisFinal is the price fuel is already in (every row before ADR 0032).
	BasisFinal PriceBasis = "final"
	// BasisBase is the contract price at the anchor fuel band, which a band-step
	// round steps up or down.
	BasisBase PriceBasis = "base"
)

// FuelPricingModel says how a fuel round moves a price. "" is the legacy
// multiplier/add round.
type FuelPricingModel string

// BandStepModel is a round that steps a base price per fuel band (CJSF).
const BandStepModel FuelPricingModel = "base_band_step"

// BandStepParams are the contract terms of a band-step surcharge, frozen on
// each band-step round and offered by the customer form (customers.fuel_pricing_*).
type BandStepParams struct {
	AnchorBandLowerTHB float64 // lower integer of band 0: 42 means 42.01-44.00
	BandWidthTHB       float64 // width of one band (CJSF: 2)
	StepBasisPoints    int     // step per band, 70 = 0.70%
	RoundToTHB         float64 // each step rounds to a multiple of this (CJSF: 5)
}

// DefaultBandStepParams are the CJSF zone-03 terms (DEFAULT_FUEL_BAND_STEP_PARAMS).
var DefaultBandStepParams = BandStepParams{AnchorBandLowerTHB: 42, BandWidthTHB: 2, StepBasisPoints: 70, RoundToTHB: 5}

// Valid reports whether the terms can price (parseBandStepParams): a finite
// anchor, a positive width and rounding unit, and 0 < bp < 10000.
func (p BandStepParams) Valid() bool {
	return finite(p.AnchorBandLowerTHB) && finite(p.BandWidthTHB) && p.BandWidthTHB > 0 &&
		p.StepBasisPoints > 0 && p.StepBasisPoints < 10000 && finite(p.RoundToTHB) && p.RoundToTHB > 0
}

// StepBandIndex is the signed index of the band holding price, counted from
// the anchor band (stepBandIndex). Bands are upper-inclusive: anchor 42,
// width 2 puts 44.00 in band 0, 44.01 in +1 and 42.00 in -1. Unbounded on
// purpose: a price outside the contract table extends the rule. ok is false
// for non-finite input or a width that is not positive.
func StepBandIndex(price, anchorLower, width float64) (int, bool) {
	if !finite(price) || !finite(anchorLower) || !finite(width) {
		return 0, false
	}
	satang := jsmath.Round(float64(price * 100))
	anchor := jsmath.Round(float64(anchorLower * 100))
	w := jsmath.Round(float64(width * 100))
	if w <= 0 {
		return 0, false
	}
	return int(math.Ceil((satang-anchor)/w)) - 1, true
}

// StepBandRange is the inclusive bounds of band step (stepBandRange): step +1,
// anchor 42, width 2 is 44.01-46.00.
func StepBandRange(step int, anchorLower, width float64) (lower, upper float64, ok bool) {
	if !finite(anchorLower) || !finite(width) {
		return 0, 0, false
	}
	anchor := jsmath.Round(float64(anchorLower * 100))
	w := jsmath.Round(float64(width * 100))
	if w <= 0 {
		return 0, 0, false
	}
	s := float64(step)
	return (anchor + float64(s*w) + 1) / 100, (anchor + float64((s+1)*w)) / 100, true
}

// PriceAtBandStep is the price of base step bands from the anchor
// (priceAtBandStep). It reproduces the contract sheet: each step starts from
// the previous step's ROUNDED price, round-half-up(prev × (1 ± bp/10000) /
// roundTo) × roundTo, in integer satang (a float misrounds Excel's exact
// ties: ฿2,500 × 1.007 = 2,517.5 → 2,520). Step 0 is base unchanged. ok is
// false for a negative or non-finite base, bp outside [0, 10000) or a
// rounding unit that is not positive.
func PriceAtBandStep(base float64, step, bp int, roundTo float64) (float64, bool) {
	if !finite(base) || base < 0 || bp < 0 || bp >= 10000 || !finite(roundTo) {
		return 0, false
	}
	// Integer-valued doubles, as V8 computes them: every value stays below 2^53, so each step is exact.
	unit := jsmath.Round(float64(roundTo * 100))
	if unit <= 0 {
		return 0, false
	}
	factor := float64(10000 + bp)
	if step < 0 {
		factor = float64(10000 - bp)
	}
	den := float64(10000 * unit)
	satang := jsmath.Round(float64(base * 100))
	for i := 0; i < step || i < -step; i++ {
		// round-half-up(satang × factor / den) × unit
		satang = float64(math.Floor((float64(float64(2*satang)*factor)+den)/float64(2*den)) * unit)
	}
	return satang / 100, true
}

// RoundMismatch says why a rate card and the fuel round in effect cannot be
// combined (ADR 0032 guard, RoundPricingMismatch). Such a trip is no_rate;
// the reason only names what to fix.
type RoundMismatch string

const (
	// FinalRateWithBandStepRound: a band-step % would compound on a price fuel is already in.
	FinalRateWithBandStepRound RoundMismatch = "final_rate_with_band_step_round"
	// BaseRateWithLegacyRound: a ±฿/× round would move a base price as if it were final.
	BaseRateWithLegacyRound RoundMismatch = "base_rate_with_legacy_round"
	// InvalidBandStepRound: a band-step round without its step or terms.
	InvalidBandStepRound RoundMismatch = "invalid_band_step_round"
)

// bandStepRound reports whether adj is a band-step round that can price: its
// step and terms are present.
func bandStepRound(adj *FuelAdjustment) bool {
	return adj != nil && adj.PricingModel == BandStepModel && adj.BandStep != nil && adj.BandStepParams != nil
}

// PriceForRound is the one place a rate card and a fuel round become a price
// (priceRateEntryForRound):
//
//   - a legacy round (or none) on a final row: Round2(rate × mult + add);
//   - a band-step round on a base row: PriceAtBandStep, reported as mult 1 and
//     add = final − base, so base × mult + add = final on every snapshot;
//   - no round on a base row: the base price (the anchor band);
//   - any other pairing is refused with its mismatch (fail loud).
func PriceForRound(rate RateEntry, adj *FuelAdjustment) (final, mult, add float64, mismatch RoundMismatch) {
	base := rate.PriceBasis == BasisBase
	if adj != nil && adj.PricingModel == BandStepModel {
		if !base {
			return 0, 0, 0, FinalRateWithBandStepRound
		}
		if !bandStepRound(adj) {
			return 0, 0, 0, InvalidBandStepRound
		}
		p := *adj.BandStepParams
		f, ok := PriceAtBandStep(rate.RateTHB, *adj.BandStep, p.StepBasisPoints, p.RoundToTHB)
		if !ok {
			return 0, 0, 0, InvalidBandStepRound
		}
		return f, 1, jsmath.Round2(f - rate.RateTHB), ""
	}
	if adj != nil && base {
		return 0, 0, 0, BaseRateWithLegacyRound
	}
	mult, add = 1, 0
	if adj != nil {
		mult, add = adj.RateMultiplier, adj.AddTHBPerTrip
	}
	return FinalRateTHB(rate.RateTHB, mult, add), mult, add, ""
}
