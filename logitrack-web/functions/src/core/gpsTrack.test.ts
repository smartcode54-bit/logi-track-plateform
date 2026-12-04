import { describe, it, expect } from "vitest";
import {
    bangkokDateStr,
    deviceKeyMatches,
    generateDeviceKey,
    hashDeviceKey,
    isValidImei,
    MAX_BATCHES_PER_REQUEST,
    parseBearer,
    parseIngestBody,
    sanitizeStatus,
    trackDocId,
    validateBatch,
} from "./gpsTrack";

const NOW = 1_764_583_200; // 2025-12-01T10:00:00Z
const pt = (t: number, lat = 13.75, lng = 100.5): unknown[] => [t, lat, lng, 42.5, 181, 0.9, 16];

describe("parseIngestBody", () => {
    it("accepts a v1 envelope and keeps batches raw", () => {
        const r = parseIngestBody({ v: 1, fw: "0.4.0+abc", status: { vbat: 3.75 }, batches: [{ pts: [] }] });
        expect(r.ok).toBe(true);
        if (r.ok) {
            expect(r.value.fw).toBe("0.4.0+abc");
            expect(r.value.status.vbat).toBe(3.75);
            expect(r.value.batches).toHaveLength(1);
        }
    });

    it("treats a missing batches field as a heartbeat", () => {
        const r = parseIngestBody({ v: 1, status: {} });
        expect(r.ok && r.value.batches.length === 0).toBe(true);
    });

    it("refuses another payload version", () => {
        expect(parseIngestBody({ v: 2, batches: [] }).ok).toBe(false);
    });

    it("refuses too many batches in one request", () => {
        const batches = Array.from({ length: MAX_BATCHES_PER_REQUEST + 1 }, () => ({ pts: [] }));
        expect(parseIngestBody({ v: 1, batches }).ok).toBe(false);
    });

    it("refuses a non-object body", () => {
        expect(parseIngestBody("hello").ok).toBe(false);
        expect(parseIngestBody(null).ok).toBe(false);
    });
});

describe("sanitizeStatus", () => {
    it("keeps known numeric fields and drops junk", () => {
        const s = sanitizeStatus({ vbat: 3.7, gps: "4", mode: "parked", extra: "x", bootReason: "power-on" });
        expect(s.vbat).toBe(3.7);
        expect(s.gps).toBeNull();
        expect(s.mode).toBe("parked");
        expect(s.bootReason).toBe("power-on");
        expect("extra" in s).toBe(false);
    });
});

describe("validateBatch", () => {
    it("accepts increasing points and maps the compact array", () => {
        const r = validateBatch({ mode: "moving", pts: [pt(NOW - 4), pt(NOW - 2)] }, NOW);
        expect(r.ok).toBe(true);
        if (r.ok) {
            expect(r.value.points[0]).toEqual({ t: NOW - 4, lat: 13.75, lng: 100.5, spd: 42.5, crs: 181, hdop: 0.9, sats: 16 });
            expect(r.value.mode).toBe("moving");
        }
    });

    it("defaults mode to moving and nulls missing hdop/sats", () => {
        const r = validateBatch({ pts: [[NOW, 13, 100, 0, 0]] }, NOW);
        expect(r.ok && r.value.mode === "moving" && r.value.points[0].hdop === null).toBe(true);
    });

    it("refuses an empty batch", () => {
        expect(validateBatch({ pts: [] }, NOW).ok).toBe(false);
    });

    it("refuses lat out of range", () => {
        const r = validateBatch({ pts: [pt(NOW, 95)] }, NOW);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toContain("lat");
    });

    it("refuses points out of time order or duplicated", () => {
        expect(validateBatch({ pts: [pt(NOW), pt(NOW - 2)] }, NOW).ok).toBe(false);
        expect(validateBatch({ pts: [pt(NOW), pt(NOW)] }, NOW).ok).toBe(false);
    });

    it("refuses points too old or in the future", () => {
        expect(validateBatch({ pts: [pt(NOW - 31 * 86400)] }, NOW).ok).toBe(false);
        expect(validateBatch({ pts: [pt(NOW + 3600)] }, NOW).ok).toBe(false);
        expect(validateBatch({ pts: [pt(NOW + 60)] }, NOW).ok).toBe(true);
    });

    it("refuses fractional timestamps", () => {
        expect(validateBatch({ pts: [[NOW + 0.5, 13, 100, 0, 0]] }, NOW).ok).toBe(false);
    });
});

describe("ids and dates", () => {
    it("builds a deterministic doc id", () => {
        expect(trackDocId("861234567890125", NOW)).toBe(`861234567890125_${NOW}`);
    });

    it("dates in Thai time — 18:00Z is already the next day in Bangkok", () => {
        expect(bangkokDateStr(Date.UTC(2026, 11, 1, 16, 59, 59) / 1000)).toBe("2026-12-01");
        expect(bangkokDateStr(Date.UTC(2026, 11, 1, 17, 0, 0) / 1000)).toBe("2026-12-02");
    });
});

describe("isValidImei", () => {
    it("checks 15 digits and the Luhn digit", () => {
        expect(isValidImei("490154203237518")).toBe(true);
        expect(isValidImei("490154203237519")).toBe(false);
        expect(isValidImei("49015420323751")).toBe(false);
        expect(isValidImei("49015420323751a")).toBe(false);
        expect(isValidImei(490154203237518)).toBe(false);
    });
});

describe("device keys", () => {
    it("generates distinct 43-char base64url keys", () => {
        const a = generateDeviceKey();
        const b = generateDeviceKey();
        expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(a).not.toBe(b);
    });

    it("matches only the key whose hash is stored", () => {
        const key = generateDeviceKey();
        const hash = hashDeviceKey(key);
        expect(deviceKeyMatches(hash, key)).toBe(true);
        expect(deviceKeyMatches(hash, generateDeviceKey())).toBe(false);
        expect(deviceKeyMatches(undefined, key)).toBe(false);
        expect(deviceKeyMatches("not-hex", key)).toBe(false);
    });

    it("parses a bearer header", () => {
        const key = generateDeviceKey();
        expect(parseBearer(`Bearer ${key}`)).toBe(key);
        expect(parseBearer(`bearer  ${key}`)).toBe(key);
        expect(parseBearer("Bearer short")).toBeNull();
        expect(parseBearer(undefined)).toBeNull();
        expect(parseBearer(key)).toBeNull();
    });
});
