package auth

import (
	"context"
	"errors"
	"net/http"

	"github.com/gofiber/fiber/v3"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/auth/authdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// MobileMe is the body of GET /v1/mobile/me (Appendix B §B.2.21): GET /v1/me, whose driver also carries the
// driver's tenant and its Firestore drivers doc id. Driver shadows Me.Driver (encoding/json takes the shallower
// field), so the key "driver" appears once.
type MobileMe struct {
	*Me
	Driver *MobileDriver `json:"driver"`
}

// MobileDriver is the linked driver of a driver principal on GET /v1/mobile/me. legacyDocId is the Firestore drivers
// doc id, or the uuid of a driver created in Go (its write-back doc id, R25): the driverId custom claim the
// setDriverClaims shim merges (C.6.3, C.6.5).
type MobileDriver struct {
	ID          uuid.UUID `json:"id"`
	TenantID    uuid.UUID `json:"tenantId"`
	LegacyDocID string    `json:"legacyDocId"`
}

// MobileMe is GET /v1/mobile/me for p: GET /v1/me plus the driver's tenant and Firestore doc id (driver null for a
// principal without a linked driver).
func (s *Service) MobileMe(ctx context.Context, p *authz.Principal) (*MobileMe, error) {
	if authz.IsSupport(p) || p.AccessMode == AccessModeSupport {
		return nil, errPermissionDenied("support has no mobile context")
	}
	me, err := s.Me(ctx, p)
	if err != nil {
		return nil, err
	}
	out := &MobileMe{Me: me}
	if p.DriverID == nil || p.TenantID == nil {
		return out, nil
	}
	err = s.system(ctx, func(q *authdb.Queries) error {
		ref, err := q.GetDriverLegacyRef(ctx, p.UserID)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return nil // unlinked since the principal was built: no driver
		case err != nil:
			return err
		}
		out.Driver = &MobileDriver{ID: *p.DriverID, TenantID: *p.TenantID, LegacyDocID: ref}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// MobileTruck is a truck as the driver's profile shows it: its plate and model.
type MobileTruck struct {
	TruckPlate *string `json:"truckPlate"`
	TruckModel *string `json:"truckModel"`
}

// MobileDriverProfile is the driver of GET /v1/mobile/me for a Go driver token (APK 4.x): MobileDriver plus what the
// profile page shows, named as the drivers read model names them (truckLicenseId, licenseType, licenseExpiredDate,
// hireDate, activeTruck, currentAssignment). The shim's GET /v1/mobile/me keeps MobileDriver alone: its body never
// changes (T32).
type MobileDriverProfile struct {
	*MobileDriver
	TruckLicenseID     *string      `json:"truckLicenseId"`
	LicenseType        *string      `json:"licenseType"`
	LicenseExpiredDate *string      `json:"licenseExpiredDate"`
	HireDate           *string      `json:"hireDate"`
	ActiveTruck        *MobileTruck `json:"activeTruck"`
	CurrentAssignment  *MobileTruck `json:"currentAssignment"`
}

// MobileDriverProfile reads the profile fields of me's own driver (the id of the principal, never a caller's); nil
// for a principal without a linked driver, or one unlinked since. A driver row that cannot be read is no profile.
func (s *Service) MobileDriverProfile(ctx context.Context, me *MobileMe) (*MobileDriverProfile, error) {
	if me == nil || me.Driver == nil {
		return nil, nil
	}
	out := &MobileDriverProfile{MobileDriver: me.Driver}
	err := s.system(ctx, func(q *authdb.Queries) error {
		row, err := q.GetDriverSelfProfile(ctx, me.Driver.ID)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return nil
		case err != nil:
			return err
		}
		out.TruckLicenseID = row.TruckLicenseID
		out.LicenseType = row.LicenseType
		out.LicenseExpiredDate = nonEmpty(row.LicenseExpiredDate)
		out.HireDate = nonEmpty(row.HireDate)
		if row.ActiveTruckPlate != nil && *row.ActiveTruckPlate != "" {
			out.ActiveTruck = &MobileTruck{TruckPlate: row.ActiveTruckPlate, TruckModel: row.ActiveTruckModel}
		}
		if row.HomeTruckPlate != nil {
			out.CurrentAssignment = &MobileTruck{TruckPlate: row.HomeTruckPlate, TruckModel: row.HomeTruckModel}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// nonEmpty is a pointer at v, nil for "".
func nonEmpty(v string) *string {
	if v == "" {
		return nil
	}
	return &v
}

// HandleMobileMe serves GET /v1/mobile/me behind the guard app.MobileGroups gives it (the setDriverClaims shim target,
// auth.RequireShim, T32; APK 4.x's Go tokens join with T55). Never cached: it carries the caller's identity.
func (s *Service) HandleMobileMe(c fiber.Ctx) error {
	c.Set(fiber.HeaderCacheControl, "no-store")
	if len(c.Queries()) > 0 {
		return httpx.ErrBadRequest("this route takes no query parameter")
	}
	me, err := s.MobileMe(c.Context(), PrincipalFrom(c))
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, me)
}
