// Package gps is our in-truck GPS tracker (ADR 0033, ported to Go by ADR 0034; spec
// shared-docs/specs/gps-tracker-telemetry-upload.md): the devices of the Security Center (register a tracker, bind it to
// a truck, issue or rotate its key, disable it) and the device-key-authenticated ingest of payload v1, which stores one
// gps_fixes row per point (ADR 0036) and keeps the device's latest fix for the dashboard map.
//
// The device routes run in db.WithPrincipal (RLS G-tenant). The ingest has no principal: it reads the device by IMEI,
// checks the key and writes in one system transaction (tools/analyzers/withsystem allow-list), the device's tenant
// stamped on every row.
package gps

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps/gpsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/db"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// LabelMax bounds a device label (the column CHECK too).
const LabelMax = 60

// Device statuses.
const (
	StatusActive   = "active"
	StatusDisabled = "disabled"
)

// Deps are the collaborators of the service.
type Deps struct {
	// Pool is the logitrack_app pool.
	Pool db.Beginner
	Log  zerolog.Logger
	// Now is the clock of the ingest's point-age checks (tests); nil = time.Now.
	Now func() time.Time
}

// Service serves /v1/gps-devices and the tracker ingest.
type Service struct {
	pool db.Beginner
	log  zerolog.Logger
	now  func() time.Time
}

// New builds the service. It does no I/O.
func New(d Deps) (*Service, error) {
	if d.Pool == nil {
		return nil, errors.New("gps: a pool is required")
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{pool: d.Pool, log: d.Log, now: d.Now}, nil
}

// Device is one gps_devices row as the Security Center reads it; the key hash is never part of it.
type Device struct {
	ID                uuid.UUID       `json:"id"`
	TenantID          uuid.UUID       `json:"tenantId"`
	IMEI              string          `json:"imei"`
	Label             string          `json:"label"`
	TruckID           *uuid.UUID      `json:"truckId"`
	TruckLicensePlate *string         `json:"truckLicensePlate"`
	Status            string          `json:"status"`
	HasKey            bool            `json:"hasKey"`
	KeyRotatedAt      *time.Time      `json:"keyRotatedAt"`
	CreatedByName     *string         `json:"createdByName"`
	CreatedAt         time.Time       `json:"createdAt"`
	LastSeenAt        *time.Time      `json:"lastSeenAt"`
	FWVersion         *string         `json:"fwVersion"`
	LastStatus        json.RawMessage `json:"lastStatus"`
	LastPointAt       *time.Time      `json:"lastPointAt"`
}

// DeviceWithKey is the answer of register and rotate: the device and its new key, shown this once.
type DeviceWithKey struct {
	Device Device `json:"device"`
	Key    string `json:"key"`
}

func utc(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}

func deviceOf(r gpsdb.ListDevicesRow) Device {
	st := json.RawMessage("null")
	if len(r.LastStatus) > 0 {
		st = r.LastStatus
	}
	return Device{ID: r.ID, TenantID: r.TenantID, IMEI: r.Imei, Label: r.Label, TruckID: r.TruckID, TruckLicensePlate: r.TruckLicensePlate,
		Status: r.Status, HasKey: r.HasKey, KeyRotatedAt: utc(r.KeyRotatedAt), CreatedByName: r.CreatedByName, CreatedAt: r.CreatedAt.UTC(),
		LastSeenAt: utc(r.LastSeenAt), FWVersion: r.FwVersion, LastStatus: st, LastPointAt: utc(r.LastPointAt)}
}

func (s *Service) tx(ctx context.Context, p *authz.Principal, fn func(q *gpsdb.Queries) error) error {
	return mapDBError(db.WithPrincipal(ctx, s.pool, p, func(tx pgx.Tx) error { return fn(gpsdb.New(tx)) }))
}

func tenantOf(p *authz.Principal) (uuid.UUID, error) {
	t := p.EffectiveTenant()
	if t == nil {
		return uuid.Nil, authz.ErrTenantRequired()
	}
	return *t, nil
}

// List is GET /v1/gps-devices: every device the caller's RLS admits (a tenant has a handful; no paging).
func (s *Service) List(ctx context.Context, p *authz.Principal) ([]Device, error) {
	var out []Device
	err := s.tx(ctx, p, func(q *gpsdb.Queries) error {
		rows, err := q.ListDevices(ctx)
		out = make([]Device, len(rows))
		for i, r := range rows {
			out[i] = deviceOf(r)
		}
		return err
	})
	return out, err
}

// RegisterInput is the body of POST /v1/gps-devices.
type RegisterInput struct {
	IMEI    string     `json:"imei"`
	Label   *string    `json:"label"`
	TruckID *uuid.UUID `json:"truckId"`
}

func cleanLabel(v *string) (string, *httpx.FieldViolation) {
	if v == nil {
		return "", nil
	}
	t := strings.TrimSpace(*v)
	if !utf8.ValidString(t) || utf8.RuneCountInString(t) > LabelMax {
		return "", &httpx.FieldViolation{Field: "label", Reason: "too_long", Params: map[string]any{"max": LabelMax}}
	}
	return t, nil
}

// truckOf resolves a truck the caller's RLS sees, in the device's tenant; unknown is 400 (never a silent unbind).
func truckOf(ctx context.Context, q *gpsdb.Queries, id uuid.UUID, tenant uuid.UUID) (*string, error) {
	t, err := q.TruckOf(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && t.TenantID != tenant) {
		return nil, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "truckId", Reason: "not_found"})
	}
	if err != nil {
		return nil, err
	}
	return &t.LicensePlate, nil
}

// Register is POST /v1/gps-devices (security:manage_gps_devices): a tracker of the acting tenant, optionally bound to
// one of its trucks; the answer carries the device key, which is never shown again. An IMEI already registered (in any
// tenant: it is a physical device) is 409 already_exists.
func (s *Service) Register(ctx context.Context, p *authz.Principal, in RegisterInput) (*DeviceWithKey, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	var bad []httpx.FieldViolation
	imei := strings.TrimSpace(in.IMEI)
	if !ValidIMEI(imei) {
		bad = append(bad, httpx.FieldViolation{Field: "imei", Reason: "invalid"})
	}
	label, v := cleanLabel(in.Label)
	if v != nil {
		bad = append(bad, *v)
	}
	if len(bad) > 0 {
		return nil, httpx.ErrInvalidArgument(bad...)
	}
	key, err := NewKey()
	if err != nil {
		return nil, err
	}
	var out DeviceWithKey
	err = s.tx(ctx, p, func(q *gpsdb.Queries) error {
		var plate *string
		if in.TruckID != nil {
			if plate, err = truckOf(ctx, q, *in.TruckID, tenant); err != nil {
				return err
			}
		}
		by, name, err := actor(ctx, q, p)
		if err != nil {
			return err
		}
		id, err := q.InsertDevice(ctx, gpsdb.InsertDeviceParams{TenantID: tenant, Imei: imei, Label: label, TruckID: in.TruckID,
			TruckLicensePlate: plate, KeyHash: HashKey(key), CreatedBy: by, CreatedByName: name})
		if err != nil {
			return err
		}
		row, err := q.GetDevice(ctx, id)
		out = DeviceWithKey{Device: deviceOf(gpsdb.ListDevicesRow(row)), Key: key}
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateInput is the body of PATCH /v1/gps-devices/{id}: absent fields keep their value; truckId null unbinds.
type UpdateInput struct {
	Label   *string `json:"label"`
	Status  *string `json:"status"`
	TruckID json.RawMessage
}

// UnmarshalJSON tells an absent truckId (keep) from null (unbind).
func (in *UpdateInput) UnmarshalJSON(b []byte) error {
	var raw struct {
		Label   *string         `json:"label"`
		Status  *string         `json:"status"`
		TruckID json.RawMessage `json:"truckId"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	in.Label, in.Status, in.TruckID = raw.Label, raw.Status, raw.TruckID
	return nil
}

// Update is PATCH /v1/gps-devices/{id} (security:manage_gps_devices): label, status (active | disabled) and the truck.
// A new truck (or none) drops the live marker, which carries the old plate; tracks keep the truck they were recorded on.
func (s *Service) Update(ctx context.Context, p *authz.Principal, id uuid.UUID, in UpdateInput) (*Device, error) {
	var bad []httpx.FieldViolation
	label, v := cleanLabel(in.Label)
	if v != nil {
		bad = append(bad, *v)
	}
	if in.Status != nil && *in.Status != StatusActive && *in.Status != StatusDisabled {
		bad = append(bad, httpx.FieldViolation{Field: "status", Reason: "invalid"})
	}
	var truck *uuid.UUID
	setTruck := len(in.TruckID) > 0
	if setTruck && string(in.TruckID) != "null" {
		var t uuid.UUID
		if err := json.Unmarshal(in.TruckID, &t); err != nil || t == uuid.Nil {
			bad = append(bad, httpx.FieldViolation{Field: "truckId", Reason: "invalid"})
		}
		truck = &t
	}
	if len(bad) > 0 {
		return nil, httpx.ErrInvalidArgument(bad...)
	}
	var out Device
	err := s.tx(ctx, p, func(q *gpsdb.Queries) error {
		if _, err := q.LockDevice(ctx, id); errors.Is(err, pgx.ErrNoRows) {
			return httpx.ErrNotFound()
		} else if err != nil {
			return err
		}
		cur, err := q.GetDevice(ctx, id)
		if err != nil {
			return err
		}
		arg := gpsdb.UpdateDeviceParams{ID: id, Label: cur.Label, Status: cur.Status, TruckID: cur.TruckID, TruckLicensePlate: cur.TruckLicensePlate}
		if in.Label != nil {
			arg.Label = label
		}
		if in.Status != nil {
			arg.Status = *in.Status
		}
		if setTruck {
			arg.TruckID, arg.TruckLicensePlate = truck, nil
			if truck != nil {
				if arg.TruckLicensePlate, err = truckOf(ctx, q, *truck, cur.TenantID); err != nil {
					return err
				}
			}
			arg.TruckChanged = !sameID(cur.TruckID, truck)
		}
		if err := q.UpdateDevice(ctx, arg); err != nil {
			return err
		}
		row, err := q.GetDevice(ctx, id)
		out = deviceOf(gpsdb.ListDevicesRow(row))
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func sameID(a, b *uuid.UUID) bool {
	return (a == nil && b == nil) || (a != nil && b != nil && *a == *b)
}

// RotateKey is POST /v1/gps-devices/{id}/rotate-key (security:manage_gps_devices): a new key, shown this once; the old
// key stops working on the device's next request.
func (s *Service) RotateKey(ctx context.Context, p *authz.Principal, id uuid.UUID) (*DeviceWithKey, error) {
	key, err := NewKey()
	if err != nil {
		return nil, err
	}
	var out DeviceWithKey
	err = s.tx(ctx, p, func(q *gpsdb.Queries) error {
		if _, err := q.LockDevice(ctx, id); errors.Is(err, pgx.ErrNoRows) {
			return httpx.ErrNotFound()
		} else if err != nil {
			return err
		}
		if err := q.SetDeviceKey(ctx, gpsdb.SetDeviceKeyParams{ID: id, KeyHash: HashKey(key)}); err != nil {
			return err
		}
		row, err := q.GetDevice(ctx, id)
		out = DeviceWithKey{Device: deviceOf(gpsdb.ListDevicesRow(row)), Key: key}
		return err
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func actor(ctx context.Context, q *gpsdb.Queries, p *authz.Principal) (*uuid.UUID, *string, error) {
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

func mapDBError(err error) error {
	var pe *pgconn.PgError
	if !errors.As(err, &pe) {
		return err
	}
	switch pe.Code {
	case "23505":
		return httpx.NewError(http.StatusConflict, "already_exists", "this IMEI is already registered").
			WithDetails(map[string]any{"reason": "imei_registered"}).Wrap(err)
	case "23503":
		return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: pe.ConstraintName, Reason: "not_found"}).Wrap(err)
	case "23514":
		return httpx.ErrInvalidArgument(httpx.FieldViolation{Field: pe.ConstraintName, Reason: "invalid"}).Wrap(err)
	case "42501":
		return authz.ErrPermissionDenied("row-level security refused the write").Wrap(err)
	}
	return err
}
