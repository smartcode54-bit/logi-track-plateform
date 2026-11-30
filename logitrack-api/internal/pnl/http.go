package pnl

import (
	"net/http"
	"slices"

	"github.com/gofiber/fiber/v3"
	"github.com/google/uuid"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/ingress"
)

// Prefix is the route prefix of the P&L on the internal listener.
const Prefix = "/v1/pnl"

// Groups are the P&L routes behind requireAuth. s may be nil while the route table is only listed. The settings
// lists are small tables served whole (no paging), as GET /v1/billing/standby-rates is.
//
//	GET  /v1/pnl/sources?from&to            accounting:view_pnl (yyyy-MM, at most 12 months)
//	GET  /v1/pnl/rates                      accounting:view_pnl
//	POST /v1/pnl/rates                      accounting:manage_pnl_settings
//	POST /v1/pnl/rates/{id}/void            accounting:manage_pnl_settings
//	GET  /v1/pnl/fixed-costs                accounting:view_pnl
//	POST /v1/pnl/fixed-costs                accounting:manage_pnl_settings
//	POST /v1/pnl/fixed-costs/{id}/void      accounting:manage_pnl_settings
func Groups(s *Service, requireAuth fiber.Handler) []ingress.Group {
	h := handlers{s}
	need := authz.RequireCap
	return []ingress.Group{{Prefix: Prefix, Mount: func(r fiber.Router) {
		r = ingress.DenyRoutes(r, "P1.0")
		r.Get("/sources", requireAuth, need(authz.AccountingViewPnl), h.sources)
		r.Get("/rates", requireAuth, need(authz.AccountingViewPnl), h.rates)
		r.Post("/rates", requireAuth, need(authz.AccountingManagePnl), h.createRate)
		r.Post("/rates/:id/void", requireAuth, need(authz.AccountingManagePnl), h.voidRate)
		r.Get("/fixed-costs", requireAuth, need(authz.AccountingViewPnl), h.fixedCosts)
		r.Post("/fixed-costs", requireAuth, need(authz.AccountingManagePnl), h.createFixedCost)
		r.Post("/fixed-costs/:id/void", requireAuth, need(authz.AccountingManagePnl), h.voidFixedCost)
	}}}
}

type handlers struct{ s *Service }

func principal(c fiber.Ctx) (*authz.Principal, error) {
	p := authz.PrincipalFrom(c)
	if p == nil {
		return nil, httpx.ErrUnauthenticated()
	}
	return p, nil
}

func pathID(c fiber.Ctx) (uuid.UUID, error) {
	id, err := uuid.Parse(c.Params("id"))
	if err != nil || id == uuid.Nil {
		return uuid.Nil, httpx.ErrNotFound()
	}
	return id, nil
}

// onlyQuery refuses an undocumented query parameter (400 bad_request, Appendix B §B.1.5).
func onlyQuery(c fiber.Ctx, allowed ...string) error {
	for k := range c.Queries() {
		if !slices.Contains(allowed, k) {
			return httpx.ErrBadRequest("unknown query parameter " + k)
		}
	}
	return nil
}

func (h handlers) sources(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c, "from", "to"); err != nil {
		return err
	}
	out, err := h.s.Sources(c.Context(), p, c.Query("from"), c.Query("to"))
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) rates(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c); err != nil {
		return err
	}
	out, err := h.s.ListRates(c.Context(), p)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) createRate(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	var in RateInput
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.CreateRate(c.Context(), p, in)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusCreated, out)
}

func (h handlers) voidRate(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	id, err := pathID(c)
	if err != nil {
		return err
	}
	var in VoidInput
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.VoidRate(c.Context(), p, id, in)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) fixedCosts(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c); err != nil {
		return err
	}
	out, err := h.s.ListFixedCosts(c.Context(), p)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) createFixedCost(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	var in FixedCostInput
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.CreateFixedCost(c.Context(), p, in)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusCreated, out)
}

func (h handlers) voidFixedCost(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	id, err := pathID(c)
	if err != nil {
		return err
	}
	var in VoidInput
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.VoidFixedCost(c.Context(), p, id, in)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}
