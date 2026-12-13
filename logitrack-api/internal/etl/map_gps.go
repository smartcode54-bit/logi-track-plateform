package etl

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/etl/dump"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/fleet/gps"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/tenancy"
)

// Our GPS tracker on main (ADR 0033; ADR 0034, migration 0032): gps_devices/{imei} -> gps_devices, gps_device_keys/{imei}
// -> gps_devices.key_hash (only sha256 of the key exists anywhere), gps_tracks/{imei}_{tFirst} -> gps_tracks (immutable:
// inserted once, never updated), and the tracker's live marker vehicle_locations/lt_{imei} -> gps_devices.last_*
// (forward only, as the ingest moves it). A device takes its bound truck's tenant, else the own fleet; its tracks take
// the device's tenant.

// loadGPSDevice: gps_devices/{imei}. The live marker (last_*) is not this document's: lastPointAt on main moves with
// every upload whatever its age, so only the lt_ marker document sets it, with its position.
func loadGPSDevice(c *docCtx) error {
	imei := c.str("imei")
	if imei == "" {
		imei = c.doc.ID
	}
	if !gps.ValidIMEI(imei) {
		return c.reject("imei", ReasonMissingRequired, "gps_devices.imei is 15 digits with a Luhn check digit", imei)
	}
	t, err := c.truck("truckId")
	if err != nil {
		return err
	}
	tenant, src := c.ownFleet(), tenancy.SourceForm
	if t.ok() && !c.quarantined(t) {
		tenant, src = t.tenant, tenancy.SourceTruck
	}
	cur, found, err := c.stampedRow("gps_devices")
	if err != nil {
		return err
	}
	tenant = c.settle(cur, found, tenant, src, "")
	status, ok := c.vocab("status", gps.StatusActive, gps.StatusDisabled)
	if !ok {
		c.find("status", ReasonStatusOutOfVocab, "neither active nor disabled; active kept", c.get("status"))
	}
	if !ok || status == "" {
		status = gps.StatusActive
	}
	label := c.str("label")
	if r := []rune(label); len(r) > gps.LabelMax {
		label = string(r[:gps.LabelMax])
	}
	by, err := c.userByUID(c.str("createdBy"))
	if err != nil {
		return err
	}
	if by == nil && strings.Contains(c.str("createdBy"), "@") {
		var id uuid.UUID
		err := c.tx.QueryRow(c.ctx, `SELECT id FROM users WHERE lower(email::text) = lower($1)`, c.str("createdBy")).Scan(&id)
		switch {
		case err == nil:
			by = &id
		case !errors.Is(err, pgx.ErrNoRows):
			return fmt.Errorf("etl: %s: user by email: %w", c.doc.Path, err)
		}
	}
	var truck *uuid.UUID
	if t.ok() {
		truck = &t.id
	}
	var status0 any
	if m, isMap := c.get("lastStatus").(map[string]any); isMap {
		status0 = plain(m)
	}
	r := newRow("gps_devices").set("tenant_id", tenant).set("tenant_source", string(c.tenantSource)).set("imei", imei).
		set("label", label).set("truck_id", truck).set("truck_license_plate", c.text("truckLicensePlate")).set("status", status).
		set("key_rotated_at", c.ts("keyRotatedAt")).set("created_by", by).set("created_by_name", c.text("createdBy")).
		set("last_seen_at", c.ts("lastSeenAt")).set("fw_version", c.text("fwVersion")).set("last_status", status0).
		setPresent("created_at", c.ts("createdAt"))
	id, err := upsertLegacy(c, r)
	if err != nil {
		return err
	}
	c.done("gps_devices", id)
	return nil
}

// loadGPSDeviceKey: gps_device_keys/{imei} -> the key hash of the device. A document whose device did not load is
// rejected and applied again once it has (gpsDeviceRowNow). The hash never enters a finding.
func loadGPSDeviceKey(c *docCtx) error {
	hash, err := hex.DecodeString(strings.ToLower(c.str("keyHash")))
	if err != nil || len(hash) != 32 {
		return c.reject("keyHash", ReasonMissingRequired, "keyHash is not a sha256 hex digest (64 hex characters)", nil)
	}
	var id uuid.UUID
	err = c.tx.QueryRow(c.ctx, `UPDATE gps_devices SET key_hash = $2 WHERE imei = $1 RETURNING id`, c.doc.ID, hash).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return c.reject("", ReasonMissingRequired, "no gps_devices row has this IMEI yet; applied once the device loads", c.doc.ID)
	}
	if err != nil {
		return fmt.Errorf("etl: %s: %w", c.doc.Path, err)
	}
	c.done("gps_devices", id)
	return nil
}

// trackIMEI is the device of a gps_tracks document: deviceId, else the IMEI part of its {imei}_{tFirst} id.
func trackIMEI(doc dump.Doc) string {
	if s, _ := doc.Fields["deviceId"].(string); strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	imei, _, _ := strings.Cut(doc.ID, "_")
	return imei
}

// gpsDeviceRowNow: a key or track document rejected before its device loaded is applied again once it has.
func gpsDeviceRowNow(ctx context.Context, tx pgx.Tx, doc dump.Doc) (bool, error) {
	imei := doc.ID
	if strings.Contains(imei, "_") {
		imei = trackIMEI(doc)
	}
	var found bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM gps_devices WHERE imei = $1)`, imei).Scan(&found)
	return found, err
}

// trackPoint is one Firestore point {t: Timestamp, lat, lng, spd, crs, hdop, sats} as the wire-order array the ingest
// stores (gps.Point).
func trackPoint(v any) (gps.Point, bool) {
	m, ok := v.(map[string]any)
	if !ok {
		return gps.Point{}, false
	}
	t, ok := toTime(m["t"])
	num := func(k string) *float64 {
		f, ok := toFloat(m[k])
		if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
			return nil
		}
		return &f
	}
	lat, lng, spd, crs := num("lat"), num("lng"), num("spd"), num("crs")
	if !ok || lat == nil || lng == nil || *lat < -90 || *lat > 90 || *lng < -180 || *lng > 180 {
		return gps.Point{}, false
	}
	p := gps.Point{T: t.Unix(), Lat: *lat, Lng: *lng, HDOP: num("hdop"), Sats: num("sats")}
	if spd != nil {
		p.Spd = *spd
	}
	if crs != nil {
		p.Crs = *crs
	}
	return p, true
}

// loadGPSTrack: gps_tracks/{imei}_{tFirst} -> gps_tracks, inserted once (ON CONFLICT DO NOTHING: a batch never changes
// at source). The truck is the one frozen at ingest; one that does not resolve stays NULL with a finding.
func loadGPSTrack(c *docCtx) error {
	raw, _ := c.get("points").([]any)
	if len(raw) == 0 || len(raw) > gps.MaxPointsPerBatch {
		return c.reject("points", ReasonMissingRequired, fmt.Sprintf("a batch holds 1 to %d points", gps.MaxPointsPerBatch), len(raw))
	}
	pts := make([]gps.Point, len(raw))
	first, last := int64(math.MaxInt64), int64(math.MinInt64)
	for i, v := range raw {
		p, ok := trackPoint(v)
		if !ok {
			return c.reject(fmt.Sprintf("points[%d]", i), ReasonMissingRequired, "a point needs t, lat and lng in range", nil)
		}
		pts[i] = p
		first, last = min(first, p.T), max(last, p.T)
	}
	imei := trackIMEI(c.doc)
	if c.doc.ID != gps.TrackKey(imei, first) {
		return c.reject("track_key", ReasonMissingRequired, "expected {imei}_{first Unix second}", c.doc.ID)
	}
	dev, err := c.one(`SELECT id, tenant_id FROM gps_devices WHERE imei = $1`, imei)
	if err != nil {
		return err
	}
	if !dev.ok() {
		return c.reject("deviceId", ReasonMissingRequired, "no gps_devices row has this IMEI yet; applied once the device loads", imei)
	}
	t, err := c.truck("truckId")
	if err != nil {
		return err
	}
	var truck *uuid.UUID
	if t.ok() {
		truck = &t.id
	}
	mode, ok := c.vocab("mode", string(gps.Moving), string(gps.Parked))
	if !ok {
		c.find("mode", ReasonStatusOutOfVocab, "neither moving nor parked; moving kept", c.get("mode"))
	}
	if !ok || mode == "" {
		mode = string(gps.Moving)
	}
	r := newRow("gps_tracks").set("tenant_id", dev.tenant).set("device_id", dev.id).set("track_key", c.doc.ID).
		set("truck_id", truck).set("truck_license_plate", c.text("truckLicensePlate")).set("bangkok_date", gps.BangkokDate(first)).
		set("first_at", time.Unix(first, 0).UTC()).set("last_at", time.Unix(last, 0).UTC()).set("point_count", len(pts)).
		set("mode", mode).set("fw_version", c.text("fwVersion")).setPresent("received_at", c.ts("receivedAt")).set("points", pts)
	if _, err := c.tx.Exec(c.ctx, r.insertSQL()+` ON CONFLICT DO NOTHING`, r.vals...); err != nil {
		return fmt.Errorf("etl: %s: %w", c.doc.Path, err)
	}
	var id uuid.UUID
	if err := c.tx.QueryRow(c.ctx, `SELECT id FROM gps_tracks WHERE track_key = $1 AND first_at = $2`, c.doc.ID, time.Unix(first, 0).UTC()).Scan(&id); err != nil {
		return fmt.Errorf("etl: %s: %w", c.doc.Path, err)
	}
	c.done("gps_tracks", id)
	return nil
}

// loadGPSLiveMarker: vehicle_locations/lt_{imei}, our tracker's marker on main -> the device's last_* columns, moved
// only to a newer fix (the ingest's rule), so a replayed or older document never drags it back.
func loadGPSLiveMarker(c *docCtx, imei string) error {
	if d := c.str("deviceId"); d != "" {
		imei = d
	}
	lat, lng, at := c.float("lat"), c.float("lng"), c.ts("lastGPSTime")
	if lat == nil || lng == nil || at == nil {
		return c.reject("lat", ReasonMissingRequired, "the tracker's marker needs lat, lng and lastGPSTime", nil)
	}
	var id uuid.UUID
	err := c.tx.QueryRow(c.ctx, `SELECT id FROM gps_devices WHERE imei = $1`, imei).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return c.reject("deviceId", ReasonMissingRequired, "no gps_devices row has this IMEI", imei)
	}
	if err != nil {
		return fmt.Errorf("etl: %s: %w", c.doc.Path, err)
	}
	moving := c.boolean("moving")
	if moving == nil {
		moving = c.boolean("engineOn")
	}
	if _, err := c.tx.Exec(c.ctx, `UPDATE gps_devices SET last_lat = $2, last_lng = $3, last_speed_kmh = $4, last_heading = $5,
		last_moving = $6, last_point_at = $7 WHERE id = $1 AND (last_point_at IS NULL OR last_point_at < $7)`,
		id, *lat, *lng, c.float("speed"), c.float("heading"), moving, *at); err != nil {
		return fmt.Errorf("etl: %s: %w", c.doc.Path, err)
	}
	c.done("gps_devices", id)
	return nil
}
