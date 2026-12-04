"use strict";
/**
 * Pure helpers for the GPS tracker ingest (ADR 0032, spec gps-tracker-telemetry-upload).
 *
 * No firebase-admin import here so the web Vitest suite can test it directly. The wire format is
 * payload v1: each point is a compact array [tUnixSec, lat, lng, speedKmh, courseDeg, hdop, sats].
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_POINT_FUTURE_SEC = exports.MAX_POINT_AGE_SEC = exports.MAX_BODY_BYTES = exports.MAX_POINTS_PER_BATCH = exports.MAX_BATCHES_PER_REQUEST = exports.GPS_PAYLOAD_VERSION = void 0;
exports.sanitizeStatus = sanitizeStatus;
exports.parseIngestBody = parseIngestBody;
exports.validateBatch = validateBatch;
exports.trackDocId = trackDocId;
exports.vehicleLocationDocId = vehicleLocationDocId;
exports.bangkokDateStr = bangkokDateStr;
exports.isValidImei = isValidImei;
exports.hashDeviceKey = hashDeviceKey;
exports.generateDeviceKey = generateDeviceKey;
exports.deviceKeyMatches = deviceKeyMatches;
exports.parseBearer = parseBearer;
const node_crypto_1 = require("node:crypto");
exports.GPS_PAYLOAD_VERSION = 1;
exports.MAX_BATCHES_PER_REQUEST = 40;
exports.MAX_POINTS_PER_BATCH = 300;
/** Request body cap — the firmware keeps each request under 48 KB. */
exports.MAX_BODY_BYTES = 64 * 1024;
/** Points older than this are refused: a device clock that far off is broken, not backlogged. */
exports.MAX_POINT_AGE_SEC = 30 * 24 * 3600;
exports.MAX_POINT_FUTURE_SEC = 5 * 60;
/** Thailand has no DST — a fixed offset is exact. */
const BANGKOK_OFFSET_SEC = 7 * 3600;
function isRecord(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
function finiteOrNull(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function shortStringOrNull(v, max = 64) {
    return typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;
}
function modeOrNull(v) {
    return v === "moving" || v === "parked" ? v : null;
}
function sanitizeStatus(raw) {
    const s = isRecord(raw) ? raw : {};
    return {
        vbat: finiteOrNull(s.vbat),
        vbatMin: finiteOrNull(s.vbatMin),
        gps: finiteOrNull(s.gps),
        net: finiteOrNull(s.net),
        rsrp: finiteOrNull(s.rsrp),
        modemDrops: finiteOrNull(s.modemDrops),
        backlog: finiteOrNull(s.backlog),
        droppedBatches: finiteOrNull(s.droppedBatches),
        mode: modeOrNull(s.mode),
        uptimeS: finiteOrNull(s.uptimeS),
        bootReason: shortStringOrNull(s.bootReason),
    };
}
/** Envelope check only (version, shape, size limits). Batches are validated by {@link validateBatch}. */
function parseIngestBody(body) {
    if (!isRecord(body))
        return { ok: false, reason: "body must be a JSON object" };
    if (body.v !== exports.GPS_PAYLOAD_VERSION)
        return { ok: false, reason: `unsupported payload version ${String(body.v)}` };
    const batches = body.batches ?? [];
    if (!Array.isArray(batches))
        return { ok: false, reason: "batches must be an array" };
    if (batches.length > exports.MAX_BATCHES_PER_REQUEST) {
        return { ok: false, reason: `too many batches (${batches.length} > ${exports.MAX_BATCHES_PER_REQUEST})` };
    }
    return {
        ok: true,
        value: {
            fw: shortStringOrNull(body.fw) ?? "unknown",
            status: sanitizeStatus(body.status),
            batches,
        },
    };
}
function parsePoint(raw, i, nowSec) {
    if (!Array.isArray(raw) || raw.length < 5)
        return { ok: false, reason: `point ${i}: expected [t,lat,lng,spd,crs,...]` };
    const [t, lat, lng, spd, crs, hdop, sats] = raw;
    if (typeof t !== "number" || !Number.isInteger(t))
        return { ok: false, reason: `point ${i}: t must be integer seconds` };
    if (t < nowSec - exports.MAX_POINT_AGE_SEC)
        return { ok: false, reason: `point ${i}: t older than 30 days` };
    if (t > nowSec + exports.MAX_POINT_FUTURE_SEC)
        return { ok: false, reason: `point ${i}: t in the future` };
    if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) {
        return { ok: false, reason: `point ${i}: lat out of range` };
    }
    if (typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        return { ok: false, reason: `point ${i}: lng out of range` };
    }
    if (typeof spd !== "number" || !Number.isFinite(spd) || spd < 0 || spd > 400) {
        return { ok: false, reason: `point ${i}: speed out of range` };
    }
    if (typeof crs !== "number" || !Number.isFinite(crs) || crs < 0 || crs > 360) {
        return { ok: false, reason: `point ${i}: course out of range` };
    }
    const h = finiteOrNull(hdop);
    const n = finiteOrNull(sats);
    return {
        ok: true,
        value: { t, lat, lng, spd, crs, hdop: h !== null && h >= 0 ? h : null, sats: n !== null && n >= 0 ? n : null },
    };
}
/** One batch: 1..MAX points, strictly increasing time, every point in range. */
function validateBatch(raw, nowSec) {
    if (!isRecord(raw))
        return { ok: false, reason: "batch must be an object" };
    const mode = modeOrNull(raw.mode) ?? "moving";
    const pts = raw.pts;
    if (!Array.isArray(pts) || pts.length === 0)
        return { ok: false, reason: "batch has no points" };
    if (pts.length > exports.MAX_POINTS_PER_BATCH)
        return { ok: false, reason: `too many points (${pts.length} > ${exports.MAX_POINTS_PER_BATCH})` };
    const points = [];
    for (let i = 0; i < pts.length; i++) {
        const p = parsePoint(pts[i], i, nowSec);
        if (!p.ok)
            return p;
        if (points.length > 0 && p.value.t <= points[points.length - 1].t) {
            return { ok: false, reason: `point ${i}: time not after the previous point` };
        }
        points.push(p.value);
    }
    return { ok: true, value: { mode, points } };
}
/** Deterministic id → a retried upload of the same batch lands on the same doc (idempotent create). */
function trackDocId(imei, tFirstSec) {
    return `${imei}_${tFirstSec}`;
}
/** Our tracker's doc in `vehicle_locations` — prefixed so it never collides with Cartrack's numeric ids. */
function vehicleLocationDocId(imei) {
    return `lt_${imei}`;
}
/** YYYY-MM-DD of a Unix-seconds instant in Thai time (UTC+7). */
function bangkokDateStr(tSec) {
    return new Date((tSec + BANGKOK_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}
/** IMEI = 15 digits with a Luhn check digit. */
function isValidImei(s) {
    if (typeof s !== "string" || !/^\d{15}$/.test(s))
        return false;
    let sum = 0;
    for (let i = 0; i < 15; i++) {
        let d = s.charCodeAt(i) - 48;
        if (i % 2 === 1) {
            d *= 2;
            if (d > 9)
                d -= 9;
        }
        sum += d;
    }
    return sum % 10 === 0;
}
function hashDeviceKey(key) {
    return (0, node_crypto_1.createHash)("sha256").update(key, "utf8").digest("hex");
}
/** 32 random bytes, base64url (43 chars) — shown to the admin once, never stored. */
function generateDeviceKey() {
    return (0, node_crypto_1.randomBytes)(32).toString("base64url");
}
/** Constant-time compare of a presented key against the stored sha256 hex. */
function deviceKeyMatches(storedHashHex, presentedKey) {
    if (typeof storedHashHex !== "string" || !/^[0-9a-f]{64}$/.test(storedHashHex))
        return false;
    const a = Buffer.from(storedHashHex, "hex");
    const b = Buffer.from(hashDeviceKey(presentedKey), "hex");
    return a.length === b.length && (0, node_crypto_1.timingSafeEqual)(a, b);
}
/** "Bearer <key>" → key, or null. */
function parseBearer(header) {
    if (typeof header !== "string")
        return null;
    const m = /^Bearer\s+(\S{16,256})$/i.exec(header.trim());
    return m ? m[1] : null;
}
//# sourceMappingURL=gpsTrack.js.map