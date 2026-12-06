"use strict";
/**
 * GPS tracker ingest — ADR 0032, spec shared-docs/specs/gps-tracker-telemetry-upload.md.
 *
 * Our in-truck tracker (logitrack-firmware) samples every 2 s and POSTs a batch every 30 s
 * (parked: every 5 min) here. Public HTTP function: a device has no Firebase user and no App Check,
 * so access control is the per-device key — `X-Device-Id: <imei>` (or `?d=<imei>`) +
 * `Authorization: Bearer <key>`,
 * checked against sha256(key) in `gps_device_keys/{imei}`.
 *
 * Per request:
 *   1. auth (401 unknown device / wrong key, 403 disabled device)
 *   2. each batch validated on its own → one `gps_tracks/{imei}_{tFirst}` doc via create()
 *      (a retried batch hits ALREADY_EXISTS and counts as accepted — idempotent)
 *   3. `vehicle_locations/lt_{imei}` moved to the newest point, only if newer than what is stored
 *   4. `gps_devices/{imei}` status (lastSeenAt, fw, battery, signal, backlog)
 *
 * A 200 means every batch in the request was handled (accepted or rejected), so the device can drop
 * all of them from its queue. A write failure returns 503 and the device retries the whole request;
 * batches already written are then accepted again as duplicates.
 *
 * The DB (asia-southeast3) has no document triggers — everything happens inside this request.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ingestGpsTrack = void 0;
const admin = __importStar(require("firebase-admin"));
const https_1 = require("firebase-functions/v2/https");
const firebase_functions_1 = require("firebase-functions");
const gpsTrack_1 = require("./core/gpsTrack");
const COL_GPS_DEVICES = "gps_devices";
const COL_GPS_DEVICE_KEYS = "gps_device_keys";
const COL_GPS_TRACKS = "gps_tracks";
const COL_VEHICLE_LOCATIONS = "vehicle_locations";
/** gRPC ALREADY_EXISTS — what DocumentReference.create() throws when the doc is there. */
const GRPC_ALREADY_EXISTS = 6;
function newestOf(batches) {
    let best = null;
    for (const b of batches) {
        const p = b.points[b.points.length - 1];
        if (!best || p.t > best.t)
            best = { t: p.t, lat: p.lat, lng: p.lng, spd: p.spd, crs: p.crs, mode: b.mode };
    }
    return best;
}
exports.ingestGpsTrack = (0, https_1.onRequest)({ region: "asia-southeast1", memory: "256MiB", timeoutSeconds: 30, maxInstances: 10 }, async (req, res) => {
    if (req.method !== "POST") {
        res.status(405).json({ ok: false, error: "POST only" });
        return;
    }
    // Cheap header checks before any Firestore read — junk traffic stops here.
    // Device id: X-Device-Id header, or ?d=<imei> — the modem's HTTP stack takes one custom
    // header reliably (used for Authorization), so the firmware puts the IMEI in the URL.
    // The IMEI is an identifier, not a secret; the key is.
    const imei = (req.get("X-Device-Id") ?? (typeof req.query.d === "string" ? req.query.d : ""))?.trim();
    const key = (0, gpsTrack_1.parseBearer)(req.get("Authorization"));
    if (!(0, gpsTrack_1.isValidImei)(imei) || !key) {
        res.status(401).json({ ok: false, error: "unauthorized" });
        return;
    }
    if ((req.rawBody?.length ?? 0) > gpsTrack_1.MAX_BODY_BYTES) {
        res.status(413).json({ ok: false, error: "body too large" });
        return;
    }
    const db = admin.firestore();
    const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
    const keyRef = db.collection(COL_GPS_DEVICE_KEYS).doc(imei);
    try {
        const [deviceSnap, keySnap] = await db.getAll(deviceRef, keyRef);
        if (!deviceSnap.exists || !keySnap.exists || !(0, gpsTrack_1.deviceKeyMatches)(keySnap.get("keyHash"), key)) {
            firebase_functions_1.logger.warn("[ingestGpsTrack] rejected key", { imei });
            res.status(401).json({ ok: false, error: "unauthorized" });
            return;
        }
        const device = deviceSnap.data() ?? {};
        if (device.status === "disabled") {
            res.status(403).json({ ok: false, error: "device disabled" });
            return;
        }
        const parsed = (0, gpsTrack_1.parseIngestBody)(req.body);
        if (!parsed.ok) {
            res.status(400).json({ ok: false, error: parsed.reason });
            return;
        }
        const { fw, status, batches } = parsed.value;
        const nowSec = Math.floor(Date.now() / 1000);
        const truckId = typeof device.truckId === "string" && device.truckId ? device.truckId : null;
        const plate = typeof device.truckLicensePlate === "string" ? device.truckLicensePlate : "";
        const receivedAt = admin.firestore.FieldValue.serverTimestamp();
        const valid = [];
        const rejected = [];
        const writes = [];
        batches.forEach((raw, index) => {
            const r = (0, gpsTrack_1.validateBatch)(raw, nowSec);
            if (!r.ok) {
                rejected.push({ index, reason: r.reason });
                return;
            }
            const b = r.value;
            valid.push(b);
            const first = b.points[0];
            const last = b.points[b.points.length - 1];
            const id = (0, gpsTrack_1.trackDocId)(imei, first.t);
            writes.push(db
                .collection(COL_GPS_TRACKS)
                .doc(id)
                .create({
                deviceId: imei,
                truckId, // frozen at ingest (R14)
                truckLicensePlate: plate,
                dateStr: (0, gpsTrack_1.bangkokDateStr)(first.t),
                firstAt: admin.firestore.Timestamp.fromMillis(first.t * 1000),
                lastAt: admin.firestore.Timestamp.fromMillis(last.t * 1000),
                pointCount: b.points.length,
                mode: b.mode,
                fwVersion: fw,
                receivedAt,
                points: b.points.map((p) => ({
                    t: admin.firestore.Timestamp.fromMillis(p.t * 1000),
                    lat: p.lat,
                    lng: p.lng,
                    spd: p.spd,
                    crs: p.crs,
                    hdop: p.hdop,
                    sats: p.sats,
                })),
            })
                .then(() => id, (e) => {
                if (e?.code === GRPC_ALREADY_EXISTS)
                    return id;
                throw e;
            }));
        });
        const accepted = await Promise.all(writes);
        // Latest position for the dashboard map — only for a device bound to a truck, and only
        // forward in time (a late backlog upload must not drag the marker back).
        const newest = newestOf(valid);
        if (truckId && newest) {
            const locRef = db.collection(COL_VEHICLE_LOCATIONS).doc((0, gpsTrack_1.vehicleLocationDocId)(imei));
            const newestTs = admin.firestore.Timestamp.fromMillis(newest.t * 1000);
            await db.runTransaction(async (tx) => {
                const cur = await tx.get(locRef);
                const curTs = cur.get("lastGPSTime");
                if (curTs instanceof admin.firestore.Timestamp && curTs.toMillis() >= newestTs.toMillis())
                    return;
                tx.set(locRef, {
                    source: "logitrack_gps",
                    deviceId: imei,
                    truckId,
                    licensePlate: plate,
                    lat: newest.lat,
                    lng: newest.lng,
                    speed: Math.round(newest.spd),
                    heading: Math.round(newest.crs),
                    moving: newest.mode === "moving",
                    // No ignition line yet — "moving" stands in for engine on (ADR 0032).
                    engineOn: newest.mode === "moving",
                    positionDescription: "",
                    lastGPSTime: newestTs,
                    updatedAt: admin.firestore.Timestamp.now(),
                });
            });
        }
        await deviceRef.update({
            lastSeenAt: admin.firestore.FieldValue.serverTimestamp(),
            fwVersion: fw,
            lastStatus: status,
            ...(newest ? { lastPointAt: admin.firestore.Timestamp.fromMillis(newest.t * 1000) } : {}),
        });
        if (rejected.length > 0) {
            firebase_functions_1.logger.warn("[ingestGpsTrack] rejected batches", { imei, rejected });
        }
        res.status(200).json({ ok: true, accepted, rejected, serverTime: nowSec });
    }
    catch (e) {
        firebase_functions_1.logger.error("[ingestGpsTrack] failed", { imei, error: e?.message });
        res.status(503).json({ ok: false, error: "temporarily unavailable" });
    }
});
//# sourceMappingURL=gpsIngest.js.map