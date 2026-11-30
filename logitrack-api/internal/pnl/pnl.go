// Package pnl serves the per-trip P&L of ADR 0031 (spec shared-docs/specs/per-trip-pnl.md), ported from main's
// browser-only Firestore feature:
//
//   - the P&L settings: GET/POST /v1/pnl/rates and /v1/pnl/fixed-costs and their POST /{id}/void. Both tables
//     (migration 0030) are announcement rows: a change is a new row with a later effective date, a mistake is voided,
//     nothing is edited or deleted (trg_announcement_void_only, no DELETE grant);
//   - GET /v1/pnl/sources: the source rows of one range of P&L months in one response (sources.go). The P&L itself
//     is computed in the browser by lib/pnlCompute.ts (ADR 0031 §9: nothing is stored, no month close).
//
// Every request runs in db.WithPrincipal under the money-path mark (RLS decides, Redis is never read). Settings are
// tenant rows of the acting tenant (EffectiveTenant): the lists and the sources name it, so the settings of a carrier
// in the own fleet's reach never price the own fleet's P&L.
package pnl

import (
	"context"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/cache"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/pnl/pnldb"
)

// The vocabularies of migration 0030 (validate/pnlSettingsSchema.ts of the web).
var (
	RateKinds      = []string{"driver_trip", "driver_standby", "helper_day", "maint_service_km", "maint_tyre_km"}
	FixedCostCats  = []string{"installment", "cmi", "vehicle_tax", "gps", "accounting", "audit", "sso", "bonus", "battery", "other", "custom"}
	truckOnlyCats  = []string{"cmi", "vehicle_tax"}
	fixedScopes    = []string{"truck", "company"}
	fixedFrequency = []string{"monthly", "yearly"}
)

// MaxAmountTHB bounds a setting amount (the zod max of the web and the CHECK of 0030).
const MaxAmountTHB = 10_000_000

// CodeAnnouncementImmutable is the 409 of a void of a row already voided (as the rate cards answer it).
const CodeAnnouncementImmutable = "announcement_immutable"

// Deps are the collaborators of the service.
type Deps struct {
	// Pool is the logitrack_app pool: every request runs in db.WithPrincipal.
	Pool db.Beginner
	// Now is the clock of the void instants; nil is time.Now.
	Now func() time.Time
}

// Service serves /v1/pnl/*.
type Service struct {
	pool db.Beginner
	now  func() time.Time
}

// New builds the service.
func New(d Deps) (*Service, error) {
	if d.Pool == nil {
		return nil, errors.New("pnl: the service needs a pool")
	}
	now := d.Now
	if now == nil {
		now = time.Now
	}
	return &Service{pool: d.Pool, now: now}, nil
}

func (s *Service) tx(ctx context.Context, p *authz.Principal, fn func(q *pnldb.Queries) error) error {
	return mapDBError(db.WithPrincipal(cache.MoneyPath(ctx), s.pool, p, func(tx pgx.Tx) error { return fn(pnldb.New(tx)) }))
}

// tenantOf is the acting tenant; a principal without one (customer scope, platform without X-Act-On-Tenant) has no P&L.
func tenantOf(p *authz.Principal) (uuid.UUID, error) {
	t := p.EffectiveTenant()
	if t == nil {
		return uuid.Nil, authz.ErrTenantRequired()
	}
	return *t, nil
}

// --- DTOs ----------------------------------------------------------------------------------------------------

// Audit are the fields both settings rows carry (PnlAuditFields of the web).
type Audit struct {
	CreatedAt     time.Time  `json:"createdAt"`
	CreatedBy     *uuid.UUID `json:"createdBy"`
	CreatedByName *string    `json:"createdByName"`
	Voided        bool       `json:"voided"`
	VoidedAt      *time.Time `json:"voidedAt"`
	VoidedBy      *uuid.UUID `json:"voidedBy"`
	VoidedReason  *string    `json:"voidedReason"`
}

// Rate is one pnl_rates row (PnlRateRow of the web): effectiveFrom is the Bangkok day yyyy-MM-dd.
type Rate struct {
	ID            uuid.UUID `json:"id"`
	Kind          string    `json:"kind"`
	AmountThb     float64   `json:"amountThb"`
	EffectiveFrom string    `json:"effectiveFrom"`
	Note          *string   `json:"note"`
	Audit
}

// FixedCost is one version of a fixed-cost item (PnlFixedCostVersion of the web); itemId groups the versions.
type FixedCost struct {
	ID                 uuid.UUID  `json:"id"`
	ItemID             string     `json:"itemId"`
	Name               string     `json:"name"`
	Category           string     `json:"category"`
	CategoryLabel      *string    `json:"categoryLabel"`
	Scope              string     `json:"scope"`
	TruckID            *uuid.UUID `json:"truckId"`
	TruckPlate         *string    `json:"truckPlate"`
	Frequency          string     `json:"frequency"`
	AmountThb          float64    `json:"amountThb"`
	EffectiveFromMonth string     `json:"effectiveFromMonth"`
	EffectiveToMonth   *string    `json:"effectiveToMonth"`
	IsStop             bool       `json:"isStop"`
	Note               *string    `json:"note"`
	Audit
}

func utc(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}

func rateOf(r pnldb.ListRatesRow) Rate {
	return Rate{ID: r.ID, Kind: r.Kind, AmountThb: r.AmountThb, EffectiveFrom: r.EffectiveFromDate.Format(time.DateOnly), Note: r.Note,
		Audit: Audit{CreatedAt: r.CreatedAt.UTC(), CreatedBy: r.CreatedBy, CreatedByName: r.CreatedByName, Voided: r.Voided,
			VoidedAt: utc(r.VoidedAt), VoidedBy: r.VoidedBy, VoidedReason: r.VoidedReason}}
}

func fixedCostOf(r pnldb.ListFixedCostsRow) FixedCost {
	return FixedCost{ID: r.ID, ItemID: r.ItemKey, Name: r.Name, Category: r.Category, CategoryLabel: r.CategoryLabel, Scope: r.Scope,
		TruckID: r.TruckID, TruckPlate: r.TruckPlateSnapshot, Frequency: r.Frequency, AmountThb: r.AmountThb,
		EffectiveFromMonth: r.EffectiveFromMonth, EffectiveToMonth: r.EffectiveToMonth, IsStop: r.IsStop, Note: r.Note,
		Audit: Audit{CreatedAt: r.CreatedAt.UTC(), CreatedBy: r.CreatedBy, CreatedByName: r.CreatedByName, Voided: r.Voided,
			VoidedAt: utc(r.VoidedAt), VoidedBy: r.VoidedBy, VoidedReason: r.VoidedReason}}
}

// --- validation ----------------------------------------------------------------------------------------------

type checker struct{ bad []httpx.FieldViolation }

func (c *checker) add(field, reason string, params map[string]any) {
	c.bad = append(c.bad, httpx.FieldViolation{Field: field, Reason: reason, Params: params})
}

func (c *checker) err() error {
	if len(c.bad) == 0 {
		return nil
	}
	return httpx.ErrInvalidArgument(c.bad...)
}

// text is a trimmed text of at most max characters; "" and nil are absent (required: a violation).
func (c *checker) text(field string, v *string, max int, required bool) *string {
	t := ""
	if v != nil {
		t = strings.TrimSpace(*v)
	}
	switch {
	case !utf8.ValidString(t):
		c.add(field, "invalid", nil)
		return nil
	case utf8.RuneCountInString(t) > max:
		c.add(field, "too_long", map[string]any{"max": max})
		return nil
	case t == "":
		if required {
			c.add(field, "required", nil)
		}
		return nil
	}
	return &t
}

func (c *checker) oneOf(field, v string, allowed []string) string {
	if !slices.Contains(allowed, v) {
		c.add(field, "invalid", map[string]any{"allowed": allowed})
	}
	return v
}

// amount is a baht amount in [0, MaxAmountTHB] with at most two decimals.
func (c *checker) amount(field string, v *float64) float64 {
	if v == nil {
		c.add(field, "required", nil)
		return 0
	}
	x := *v
	if math.IsNaN(x) || x < 0 || x > MaxAmountTHB || math.Abs(x*100-math.Round(x*100)) > 1e-6 {
		c.add(field, "invalid", map[string]any{"min": 0, "max": MaxAmountTHB})
	}
	return x
}

// day is a Bangkok calendar day yyyy-MM-dd that exists (2026-02-30 is refused).
func (c *checker) day(field, v string) time.Time {
	d, err := time.Parse(time.DateOnly, v)
	if err != nil {
		c.add(field, "invalid", map[string]any{"format": "yyyy-MM-dd"})
	}
	return d
}

var monthRx = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)

func (c *checker) month(field, v string, required bool) *string {
	v = strings.TrimSpace(v)
	if v == "" {
		if required {
			c.add(field, "required", nil)
		}
		return nil
	}
	if !monthRx.MatchString(v) {
		c.add(field, "invalid", map[string]any{"format": "yyyy-MM"})
		return nil
	}
	return &v
}

// --- rates ---------------------------------------------------------------------------------------------------

// RateInput is the body of POST /v1/pnl/rates.
type RateInput struct {
	Kind          string   `json:"kind"`
	AmountThb     *float64 `json:"amountThb"`
	EffectiveFrom string   `json:"effectiveFrom"`
	Note          *string  `json:"note"`
}

// ListRates is GET /v1/pnl/rates (accounting:view_pnl): every rate row of the acting tenant, voided ones included
// (the settings page shows them struck out; lib/pnl/settings.ts skips them), newest effective date first.
func (s *Service) ListRates(ctx context.Context, p *authz.Principal) ([]Rate, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	out := []Rate{}
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		rows, err := q.ListRates(ctx, tenant)
		for _, r := range rows {
			out = append(out, rateOf(r))
		}
		return err
	})
	return out, err
}

// CreateRate is POST /v1/pnl/rates (accounting:manage_pnl_settings): always a new row.
func (s *Service) CreateRate(ctx context.Context, p *authz.Principal, in RateInput) (*Rate, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	var ck checker
	kind := ck.oneOf("kind", in.Kind, RateKinds)
	amount := ck.amount("amountThb", in.AmountThb)
	day := ck.day("effectiveFrom", in.EffectiveFrom)
	note := ck.text("note", in.Note, 500, false)
	if err := ck.err(); err != nil {
		return nil, err
	}
	var out Rate
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		by, name, err := actor(ctx, q, p)
		if err != nil {
			return err
		}
		id, err := q.InsertRate(ctx, pnldb.InsertRateParams{TenantID: tenant, Kind: kind, AmountThb: amount, EffectiveFromDate: day,
			Note: note, CreatedBy: by, CreatedByName: name})
		if err != nil {
			return err
		}
		row, err := q.GetRate(ctx, id)
		out = rateOf(pnldb.ListRatesRow(row))
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// VoidInput is the body of POST /v1/pnl/{rates,fixed-costs}/{id}/void.
type VoidInput struct {
	Reason string `json:"reason"`
}

func voidArgs(p *authz.Principal, in VoidInput) (string, uuid.UUID, error) {
	var ck checker
	reason := ck.text("reason", &in.Reason, 500, true)
	if err := ck.err(); err != nil {
		return "", uuid.Nil, err
	}
	if p.IsMachine() {
		return "", uuid.Nil, authz.ErrPermissionDenied("a void needs a user")
	}
	return *reason, p.UserID, nil
}

// VoidRate is POST /v1/pnl/rates/{id}/void (accounting:manage_pnl_settings): the only change a rate row takes; a row
// of another tenant is 404, an already voided one 409 announcement_immutable (already_voided).
func (s *Service) VoidRate(ctx context.Context, p *authz.Principal, id uuid.UUID, in VoidInput) (*Rate, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	reason, by, err := voidArgs(p, in)
	if err != nil {
		return nil, err
	}
	var out Rate
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		cur, err := q.LockRate(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && cur.TenantID != tenant) {
			return httpx.ErrNotFound()
		}
		if err != nil {
			return err
		}
		if cur.Voided {
			return errAlreadyVoided()
		}
		if err := q.VoidRate(ctx, pnldb.VoidRateParams{ID: id, VoidedAt: ptr(s.now().UTC()), VoidedBy: &by, Reason: &reason}); err != nil {
			return err
		}
		row, err := q.GetRate(ctx, id)
		out = rateOf(pnldb.ListRatesRow(row))
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// --- fixed costs ---------------------------------------------------------------------------------------------

// FixedCostInput is the body of POST /v1/pnl/fixed-costs: a new item (no itemId) or a new version of one (amount
// change or stop from effectiveFromMonth). truckPlate is not read: the plate is the truck's, read under RLS.
type FixedCostInput struct {
	ItemID             *string    `json:"itemId"`
	Name               *string    `json:"name"`
	Category           string     `json:"category"`
	CategoryLabel      *string    `json:"categoryLabel"`
	Scope              string     `json:"scope"`
	TruckID            *uuid.UUID `json:"truckId"`
	Frequency          string     `json:"frequency"`
	AmountThb          *float64   `json:"amountThb"`
	EffectiveFromMonth string     `json:"effectiveFromMonth"`
	EffectiveToMonth   *string    `json:"effectiveToMonth"`
	IsStop             bool       `json:"isStop"`
	Note               *string    `json:"note"`
}

// ListFixedCosts is GET /v1/pnl/fixed-costs (accounting:view_pnl): every version of the acting tenant's items.
func (s *Service) ListFixedCosts(ctx context.Context, p *authz.Principal) ([]FixedCost, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	out := []FixedCost{}
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		rows, err := q.ListFixedCosts(ctx, tenant)
		for _, r := range rows {
			out = append(out, fixedCostOf(r))
		}
		return err
	})
	return out, err
}

// CreateFixedCost is POST /v1/pnl/fixed-costs (accounting:manage_pnl_settings): the rules of pnlFixedCostInputSchema
// (spec §4.2), checked again by the CHECKs of 0030.
func (s *Service) CreateFixedCost(ctx context.Context, p *authz.Principal, in FixedCostInput) (*FixedCost, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	var ck checker
	item := ck.text("itemId", in.ItemID, 64, false)
	name := ck.text("name", in.Name, 120, true)
	category := ck.oneOf("category", in.Category, FixedCostCats)
	label := ck.text("categoryLabel", in.CategoryLabel, 60, false)
	scope := ck.oneOf("scope", in.Scope, fixedScopes)
	frequency := ck.oneOf("frequency", in.Frequency, fixedFrequency)
	amount := ck.amount("amountThb", in.AmountThb)
	from := ck.month("effectiveFromMonth", in.EffectiveFromMonth, true)
	var to *string
	if in.EffectiveToMonth != nil {
		to = ck.month("effectiveToMonth", *in.EffectiveToMonth, false)
	}
	note := ck.text("note", in.Note, 500, false)
	switch {
	case scope == "truck" && in.TruckID == nil:
		ck.add("truckId", "required", nil)
	case scope == "company" && in.TruckID != nil:
		ck.add("truckId", "not_allowed", nil)
	}
	if slices.Contains(truckOnlyCats, category) && scope != "truck" {
		ck.add("scope", "per_truck_category", nil)
	}
	if category == "custom" && label == nil {
		ck.add("categoryLabel", "required", nil)
	}
	if category != "custom" {
		label = nil
	}
	if from != nil && to != nil && *to < *from {
		ck.add("effectiveToMonth", "before_start", nil)
	}
	if in.IsStop && to != nil {
		ck.add("effectiveToMonth", "not_allowed", nil)
	}
	if err := ck.err(); err != nil {
		return nil, err
	}
	var out FixedCost
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		if item != nil {
			ok, err := q.FixedCostItemExists(ctx, pnldb.FixedCostItemExistsParams{TenantID: tenant, ItemKey: *item})
			if err != nil {
				return err
			}
			if !ok {
				return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "itemId", Reason: "not_found"})
			}
		}
		var plate *string
		if in.TruckID != nil {
			v, err := q.TruckPlate(ctx, *in.TruckID)
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "truckId", Reason: "not_found"})
			}
			if err != nil {
				return err
			}
			plate = &v
		}
		by, byName, err := actor(ctx, q, p)
		if err != nil {
			return err
		}
		id, err := q.InsertFixedCost(ctx, pnldb.InsertFixedCostParams{TenantID: tenant, ItemKey: item, Name: *name, Category: category,
			CategoryLabel: label, Scope: scope, TruckID: in.TruckID, TruckPlateSnapshot: plate, Frequency: frequency, AmountThb: amount,
			EffectiveFromMonth: *from, EffectiveToMonth: to, IsStop: in.IsStop, Note: note, CreatedBy: by, CreatedByName: byName})
		if err != nil {
			return err
		}
		row, err := q.GetFixedCost(ctx, id)
		out = fixedCostOf(pnldb.ListFixedCostsRow(row))
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// VoidFixedCost is POST /v1/pnl/fixed-costs/{id}/void (accounting:manage_pnl_settings): voids one version.
func (s *Service) VoidFixedCost(ctx context.Context, p *authz.Principal, id uuid.UUID, in VoidInput) (*FixedCost, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	reason, by, err := voidArgs(p, in)
	if err != nil {
		return nil, err
	}
	var out FixedCost
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		cur, err := q.LockFixedCost(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && cur.TenantID != tenant) {
			return httpx.ErrNotFound()
		}
		if err != nil {
			return err
		}
		if cur.Voided {
			return errAlreadyVoided()
		}
		if err := q.VoidFixedCost(ctx, pnldb.VoidFixedCostParams{ID: id, VoidedAt: ptr(s.now().UTC()), VoidedBy: &by, Reason: &reason}); err != nil {
			return err
		}
		row, err := q.GetFixedCost(ctx, id)
		out = fixedCostOf(pnldb.ListFixedCostsRow(row))
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// --- helpers -------------------------------------------------------------------------------------------------

// actor is who writes: the user and their display name at the time (createdByName); a machine principal is nobody.
func actor(ctx context.Context, q *pnldb.Queries, p *authz.Principal) (*uuid.UUID, *string, error) {
	if p.IsMachine() {
		return nil, nil, nil
	}
	id := p.UserID
	name, err := q.ActorName(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && name == "") {
		return &id, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return &id, &name, nil
}

func ptr[T any](v T) *T { return &v }

func errAlreadyVoided() *httpx.Error {
	return httpx.NewError(http.StatusConflict, CodeAnnouncementImmutable, "P&L settings rows are immutable; void it or add a new row").
		WithDetails(map[string]any{"reason": "already_voided"})
}

func mapDBError(err error) error {
	var pe *pgconn.PgError
	if !errors.As(err, &pe) {
		return err
	}
	switch pe.Code {
	case "23503":
		return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: pe.ConstraintName, Reason: "not_found"}).Wrap(err)
	case "23514":
		return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: pe.ConstraintName, Reason: "invalid"}).Wrap(err)
	case "23000":
		return errAlreadyVoided().Wrap(err)
	case "42501":
		return authz.ErrPermissionDenied("row-level security refused the write").Wrap(err)
	case "40P01", "40001":
		return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeUnavailable, "the database aborted a conflicting write").
			WithDetails(map[string]any{"reason": "contention"}).Wrap(err)
	}
	return err
}
