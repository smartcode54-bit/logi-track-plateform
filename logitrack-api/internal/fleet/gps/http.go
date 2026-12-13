package gps

import (
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/gofiber/fiber/v3"
	"github.com/google/uuid"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/ingress"
)

// Route prefixes: the devices on the internal listener, the tracker upload on the public one (ADR 0034: /public/v1 is
// the public group of inbound machine posts; the device key is the access control).
const (
	DevicesPrefix = "/v1/gps-devices"
	// HistoryPrefix holds the route history read.
	HistoryPrefix = "/v1/gps"
	PublicPrefix  = "/public/v1"
	// IngestPath is the tracker's upload URL below PublicPrefix; the firmware appends ?d=<imei>.
	IngestPath = "/gps/tracks"
)

// Groups are the GPS tracker routes. s may be nil while the route table is only listed.
//
//	GET   /v1/gps-devices                    security:manage_gps_devices | fleet:view_gps_history (no key material)
//	POST  /v1/gps-devices                    security:manage_gps_devices (201 {device, key}: the key is shown once)
//	PATCH /v1/gps-devices/{id}               security:manage_gps_devices
//	POST  /v1/gps-devices/{id}/rotate-key    security:manage_gps_devices ({device, key})
//	GET   /v1/gps/tracks?truckId&date        fleet:view_gps_history (one truck's batches of a Bangkok day)
//	POST  /v1/gps/stop-places                fleet:view_gps_history (nearest hub labels for one day of stops)
//	POST  /public/v1/gps/tracks?d={imei}     device key (Authorization: Bearer), payload v1 (public listener too)
func Groups(s *Service, requireAuth fiber.Handler) []ingress.Group {
	h := handlers{s}
	need := authz.RequireCap(authz.SecurityManageGPSDevices)
	return []ingress.Group{
		{Prefix: DevicesPrefix, Mount: func(r fiber.Router) {
			r = ingress.DenyRoutes(r, "P1.0")
			// The route history page names the trucks that carry a tracker from this list.
			r.Get("", requireAuth, authz.RequireCap(authz.SecurityManageGPSDevices, authz.FleetViewGPSHistory), h.list)
			r.Post("", requireAuth, need, h.register)
			r.Patch("/:id", requireAuth, need, h.update)
			r.Post("/:id/rotate-key", requireAuth, need, h.rotate)
		}},
		{Prefix: HistoryPrefix, Mount: func(r fiber.Router) {
			r = ingress.DenyRoutes(r, "P1.0")
			r.Get("/tracks", requireAuth, authz.RequireCap(authz.FleetViewGPSHistory), h.tracks)
			r.Post("/stop-places", requireAuth, authz.RequireCap(authz.FleetViewGPSHistory), h.stopPlaces)
		}},
		{Prefix: PublicPrefix, Public: true, Mount: func(r fiber.Router) {
			r.Post(IngestPath, h.ingest)
		}},
	}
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

func onlyQuery(c fiber.Ctx, allowed ...string) error {
	for k := range c.Queries() {
		if !slices.Contains(allowed, k) {
			return httpx.ErrBadRequest("unknown query parameter " + k)
		}
	}
	return nil
}

func (h handlers) list(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c); err != nil {
		return err
	}
	out, err := h.s.List(c.Context(), p)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) tracks(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c, "truckId", "date", "source"); err != nil {
		return err
	}
	truck, err := uuid.Parse(c.Query("truckId"))
	if err != nil || truck == uuid.Nil {
		return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "truckId", Reason: "invalid"})
	}
	out, err := h.s.History(c.Context(), p, truck, c.Query("date"), c.Query("source"))
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) stopPlaces(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	if err := onlyQuery(c); err != nil {
		return err
	}
	if len(c.Body()) > 32*1024 {
		return httpx.ErrBadRequest("stop list too large")
	}
	var in struct {
		Stops []StopLocation `json:"stops"`
	}
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.StopPlaces(c.Context(), p, in.Stops)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) register(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	var in RegisterInput
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.Register(c.Context(), p, in)
	if err != nil {
		return err
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	return httpx.JSON(c, http.StatusCreated, out)
}

func (h handlers) update(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	id, err := pathID(c)
	if err != nil {
		return err
	}
	var in UpdateInput
	if err := httpx.DecodeJSON(c, &in); err != nil {
		return err
	}
	out, err := h.s.Update(c.Context(), p, id, in)
	if err != nil {
		return err
	}
	return httpx.JSON(c, http.StatusOK, out)
}

func (h handlers) rotate(c fiber.Ctx) error {
	p, err := principal(c)
	if err != nil {
		return err
	}
	id, err := pathID(c)
	if err != nil {
		return err
	}
	out, err := h.s.RotateKey(c.Context(), p, id)
	if err != nil {
		return err
	}
	c.Set(fiber.HeaderCacheControl, "no-store")
	return httpx.JSON(c, http.StatusOK, out)
}

// deviceJSON answers the tracker in the shapes of main's ingestGpsTrack (wire contract v1, spec R17): the bare object,
// not the {"data": ...} envelope of the API, so a device moved from the Cloud Function needs only a new URL.
func deviceJSON(c fiber.Ctx, status int, v any) error {
	c.Set(fiber.HeaderCacheControl, "no-store")
	return c.Status(status).JSON(v)
}

func deviceError(c fiber.Ctx, status int, msg string) error {
	return deviceJSON(c, status, fiber.Map{"ok": false, "error": msg})
}

// ingest is POST /public/v1/gps/tracks: the device id comes from X-Device-Id or ?d= (the modem's HTTP stack sends one
// custom header reliably, the Authorization), the key from Authorization: Bearer. Cheap checks come before any read.
func (h handlers) ingest(c fiber.Ctx) error {
	imei := strings.TrimSpace(c.Get("X-Device-Id"))
	if imei == "" {
		imei = strings.TrimSpace(c.Query("d"))
	}
	key := ParseBearer(c.Get(fiber.HeaderAuthorization))
	if !ValidIMEI(imei) || key == "" {
		return deviceError(c, http.StatusUnauthorized, "unauthorized")
	}
	if len(c.Body()) > MaxBodyBytes {
		return deviceError(c, http.StatusRequestEntityTooLarge, "body too large")
	}
	out, err := h.s.Ingest(c.Context(), imei, key, c.Body())
	var bad *BadRequest
	switch {
	case err == nil:
		return deviceJSON(c, http.StatusOK, out)
	case errors.Is(err, ErrUnauthorized):
		h.s.log.Warn().Str("imei", imei).Msg("gps ingest: rejected key")
		return deviceError(c, http.StatusUnauthorized, "unauthorized")
	case errors.Is(err, ErrDeviceDisabled):
		return deviceError(c, http.StatusForbidden, "device disabled")
	case errors.As(err, &bad):
		return deviceError(c, http.StatusBadRequest, bad.Reason)
	}
	h.s.log.Error().Err(err).Str("imei", imei).Msg("gps ingest failed")
	return deviceError(c, http.StatusServiceUnavailable, "temporarily unavailable")
}
