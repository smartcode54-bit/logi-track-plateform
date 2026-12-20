package drivers

import (
	"context"
	"strings"

	"github.com/gofiber/fiber/v3"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/drivers/driversdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// DriverPeer is a row of GET /v1/mobile/drivers: the minimal non-PII identity returned by
// PostgreSQL driver_directory() for the check-in helper/trainee picker.
type DriverPeer struct {
	ID         uuid.UUID `json:"id"`
	FullNameTh string    `json:"fullNameTh"`
	FirstName  string    `json:"firstName"`
	LastName   string    `json:"lastName"`
}

// DriverDirectory is GET /v1/mobile/drivers for a driver acting as itself (driver:self):
// lists the non-inactive peer drivers of the caller's own tenant via SECURITY DEFINER
// driver_directory() (excluding the caller themselves), optionally filtered by q.
func (s *Service) DriverDirectory(ctx context.Context, p *authz.Principal, q string) ([]DriverPeer, error) {
	if p == nil || p.DriverID == nil || p.TenantID == nil {
		return nil, authz.ErrPermissionDenied("the route acts for a driver (driver:self)")
	}
	me := *p.DriverID
	term := strings.ToLower(strings.TrimSpace(q))

	out := make([]DriverPeer, 0)
	err := s.tx(ctx, p, func(tx pgx.Tx, _ *driversdb.Queries) error {
		rows, err := tx.Query(ctx, `SELECT id, coalesce(full_name_th, ''), coalesce(first_name, ''), coalesce(last_name, '') FROM driver_directory()`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var peer DriverPeer
			if err := rows.Scan(&peer.ID, &peer.FullNameTh, &peer.FirstName, &peer.LastName); err != nil {
				return err
			}
			if peer.ID == me {
				continue
			}
			if term != "" {
				haystack := strings.ToLower(peer.FullNameTh + " " + peer.FirstName + " " + peer.LastName)
				if !strings.Contains(haystack, term) {
					continue
				}
			}
			out = append(out, peer)
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// DriverRoutes mounts the driver peer directory route below /v1/mobile:
//
//	GET /v1/mobile/drivers   mobile:checkin   the driver's company peer drivers for the helper picker
func DriverRoutes(s *Service, requireAuth fiber.Handler) func(r fiber.Router) {
	h := handlers{s}
	return func(r fiber.Router) {
		r.Get("/drivers", requireAuth, authz.RequireCap(authz.MobileCheckin), h.driverDirectory)
	}
}

func (h handlers) driverDirectory(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c, "q"); err != nil {
		return err
	}
	rows, err := h.s.DriverDirectory(c.Context(), p, c.Query("q"))
	if err != nil {
		return err
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	return httpx.Page(c, rows, "", nil)
}
