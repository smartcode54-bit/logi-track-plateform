import { describe, expect, it } from "vitest";
import {
    bangkokDateStr,
    bangkokTimeStr,
    computeRouteDay,
    dayWindow,
    detectStops,
    distanceM,
    flattenTrackDocs,
    GPS_HISTORY,
    nearestPlace,
    pointIndexAtTime,
    segmentDistanceM,
    splitSegments,
    type HistoryPoint,
} from "./gpsHistory";

const T0 = Date.parse("2026-12-01T08:00:00+07:00");
const S = 1000;
const MIN = 60 * S;
// ~11.1 m per 0.0001° latitude
const p = (tMs: number, lat: number, spd: number, lng = 100.5): HistoryPoint => ({ t: tMs, lat, lng, spd, crs: 0 });

/** Driving north: one point every 2 s at ~40 km/h (~22 m per point). */
function drive(startMs: number, startLat: number, count: number): HistoryPoint[] {
    return Array.from({ length: count }, (_, i) => p(startMs + i * 2 * S, startLat + i * 0.0002, 40));
}

/** Parked: one point every 60 s with ~5 m wobble. */
function park(startMs: number, lat: number, minutes: number): HistoryPoint[] {
    return Array.from({ length: minutes + 1 }, (_, i) => p(startMs + i * MIN, lat + (i % 2 ? 0.00004 : -0.00004), 0.4));
}

describe("dayWindow / Thai time", () => {
    it("builds the Thai day window", () => {
        const w = dayWindow("2026-12-01");
        expect(new Date(w.fromMs).toISOString()).toBe("2026-11-30T17:00:00.000Z");
        expect(new Date(w.toMs).toISOString()).toBe("2026-12-01T16:59:59.999Z");
        expect(bangkokDateStr(w.toMs)).toBe("2026-12-01");
        expect(bangkokDateStr(w.toMs + 1)).toBe("2026-12-02");
        expect(bangkokTimeStr(T0)).toBe("08:00:00");
    });
});

describe("flattenTrackDocs", () => {
    it("keeps only points inside the window, sorted and de-duplicated, across a batch spanning midnight", () => {
        const midnight = Date.parse("2026-12-02T00:00:00+07:00");
        const docs = [
            { points: [p(midnight - 4 * S, 13.7, 30), p(midnight - 2 * S, 13.7002, 30), p(midnight, 13.7004, 30)] },
            { points: [p(midnight + 2 * S, 13.7006, 30), p(midnight, 13.7004, 30)] },
        ];
        const d1 = dayWindow("2026-12-01");
        const d2 = dayWindow("2026-12-02");
        expect(flattenTrackDocs(docs, d1.fromMs, d1.toMs).map((x) => x.t)).toEqual([midnight - 4 * S, midnight - 2 * S]);
        expect(flattenTrackDocs(docs, d2.fromMs, d2.toMs).map((x) => x.t)).toEqual([midnight, midnight + 2 * S]);
    });

    it("drops a GPS jump", () => {
        const pts = [p(T0, 13.7, 40), p(T0 + 2 * S, 13.8, 40), p(T0 + 4 * S, 13.7004, 40)]; // 11 km in 2 s
        expect(flattenTrackDocs([{ points: pts }], 0, Infinity).map((x) => x.lat)).toEqual([13.7, 13.7004]);
    });
});

describe("splitSegments / distance", () => {
    it("treats a > 5 min hole as a gap and does not count it as distance", () => {
        const a = drive(T0, 13.7, 31); // 60 s, ~0.66 km
        const b = drive(T0 + 20 * MIN, 13.8, 31); // after 20 min, 11 km further north
        const pts = [...a, ...b];
        const { segments, gaps } = splitSegments(pts);
        expect(segments).toHaveLength(2);
        expect(gaps).toHaveLength(1);
        expect(gaps[0].straightM).toBeGreaterThan(10_000);
        const total = segments.reduce((s, seg) => s + segmentDistanceM(pts, seg), 0);
        expect(total).toBeGreaterThan(1200);
        expect(total).toBeLessThan(1400);
    });

    it("does not count wobble while parked", () => {
        const pts = park(T0, 13.7, 30);
        const { segments } = splitSegments(pts);
        expect(segmentDistanceM(pts, segments[0])).toBe(0);
    });
});

describe("detectStops", () => {
    it("finds a 10-minute stop between two drives", () => {
        const a = drive(T0, 13.7, 30);
        const lastA = a[a.length - 1];
        const stop = park(lastA.t + 2 * S, lastA.lat, 10);
        const b = drive(stop[stop.length - 1].t + 2 * S, lastA.lat, 30);
        const stops = detectStops([...a, ...stop, ...b]);
        expect(stops).toHaveLength(1);
        expect(stops[0].durationMs).toBe(10 * MIN);
        expect(distanceM(stops[0], lastA)).toBeLessThan(10);
    });

    it("ignores a 1-minute red light", () => {
        const a = drive(T0, 13.7, 30);
        const lastA = a[a.length - 1];
        const light = Array.from({ length: 31 }, (_, i) => p(lastA.t + 2 * S + i * 2 * S, lastA.lat, 0));
        const b = drive(light[light.length - 1].t + 2 * S, lastA.lat, 30);
        expect(detectStops([...a, ...light, ...b])).toHaveLength(0);
    });

    it("bridges a data gap while parked in the same place", () => {
        const before = park(T0, 13.7, 2);
        const after = park(T0 + 40 * MIN, 13.70005, 2); // device off 38 min, ~5 m away
        const stops = detectStops([...before, ...after]);
        expect(stops).toHaveLength(1);
        expect(stops[0].durationMs).toBe(42 * MIN);
    });

    it("does not merge a gap where the truck moved", () => {
        const before = park(T0, 13.7, 5);
        const after = park(T0 + 40 * MIN, 13.75, 5); // 5.5 km away
        expect(detectStops([...before, ...after])).toHaveLength(2);
    });

    it("does not call slow creeping traffic a stop", () => {
        const creep = Array.from({ length: 300 }, (_, i) => p(T0 + i * 2 * S, 13.7 + i * 0.00001, 2)); // ~0.55 m/s
        expect(detectStops(creep)).toHaveLength(0);
    });
});

describe("computeRouteDay summary", () => {
    it("adds up driving, stopped time and distance", () => {
        const a = drive(T0, 13.7, 151); // 5 min
        const lastA = a[a.length - 1];
        const stop = park(lastA.t + 2 * S, lastA.lat, 10);
        const b = drive(stop[stop.length - 1].t + 2 * S, lastA.lat, 151);
        const day = computeRouteDay([{ points: [...a, ...stop, ...b] }], 0, Infinity);
        expect(day.summary.stopCount).toBe(1);
        expect(day.summary.stoppedMs).toBe(10 * MIN);
        expect(day.summary.drivingMs).toBeGreaterThan(10 * MIN - 5 * S);
        expect(day.summary.drivingMs).toBeLessThan(10 * MIN + 10 * S);
        expect(day.summary.distanceKm).toBeGreaterThan(6.4);
        expect(day.summary.distanceKm).toBeLessThan(6.9);
        expect(day.summary.maxSpeedKmh).toBe(40);
        expect(day.summary.gapCount).toBe(0);
    });

    it("is empty for no data", () => {
        const day = computeRouteDay([], 0, Infinity);
        expect(day.points).toHaveLength(0);
        expect(day.summary.firstMs).toBeNull();
        expect(day.summary.distanceKm).toBe(0);
    });
});

describe("nearestPlace / pointIndexAtTime", () => {
    it("names a stop after the nearest hub within the radius", () => {
        const places = [
            { label: "Far", lat: 13.71, lng: 100.5 },
            { label: "Near", lat: 13.7015, lng: 100.5 }, // ~167 m
        ];
        expect(nearestPlace(13.7, 100.5, places)?.label).toBe("Near");
        expect(nearestPlace(13.7, 100.5, places, 100)).toBeNull();
        expect(GPS_HISTORY.placeMaxM).toBe(300);
    });

    it("finds the point closest in time", () => {
        const pts = [p(T0, 1, 0), p(T0 + 10 * S, 1, 0), p(T0 + 20 * S, 1, 0)];
        expect(pointIndexAtTime(pts, T0 - S)).toBe(0);
        expect(pointIndexAtTime(pts, T0 + 4 * S)).toBe(0);
        expect(pointIndexAtTime(pts, T0 + 6 * S)).toBe(1);
        expect(pointIndexAtTime(pts, T0 + 99 * S)).toBe(2);
        expect(pointIndexAtTime([], T0)).toBe(-1);
    });
});
