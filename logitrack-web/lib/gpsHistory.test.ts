import { describe, expect, it } from "vitest";
import {
    bangkokDateStr,
    bangkokTimeStr,
    buildDrawPath,
    computeRouteDay,
    dayWindow,
    detectStops,
    distanceM,
    flattenTrackDocs,
    flattenTrackDocsWithStats,
    GPS_HISTORY,
    nearestPlace,
    pointIndexAtTime,
    removeSpikes,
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

    it("sorts overlapping batches and filters without changing cached input", () => {
        const fixes = drive(T0, 13.7, 5);
        const bad = { ...fixes[1], sats: 2 };
        const docs = [{ points: [bad, fixes[2], fixes[3]] }, { points: [fixes[0], fixes[1], fixes[4]] }];
        const original = structuredClone(docs);
        const result = flattenTrackDocsWithStats(docs, T0, Infinity);
        expect(result.points).toEqual([fixes[0], fixes[2], fixes[3], fixes[4]]);
        expect(result.stats.lowQuality).toBe(1);
        expect(docs).toEqual(original);
    });

    it("drops a GPS jump", () => {
        const pts = [p(T0, 13.7, 40), p(T0 + 2 * S, 13.8, 40), p(T0 + 4 * S, 13.7004, 40)]; // 11 km in 2 s
        expect(flattenTrackDocs([{ points: pts }], 0, Infinity).map((x) => x.lat)).toEqual([13.7, 13.7004]);
    });
});

describe("fix quality filter", () => {
    it("drops poor HDOP and too few satellites, keeps unknown, and counts what it dropped", () => {
        const pts: HistoryPoint[] = [
            { ...p(T0, 13.7, 40), hdop: 0.9, sats: 12 },
            { ...p(T0 + 2 * S, 13.7002, 40), hdop: 8.5, sats: 5 }, // HDOP too high
            { ...p(T0 + 4 * S, 13.7004, 40), hdop: 1.2, sats: 3 }, // no 3D fix
            { ...p(T0 + 6 * S, 13.7006, 40), hdop: null, sats: null }, // unknown -> kept
            p(T0 + 8 * S, 13.7008, 40), // old data without the fields -> kept
            { ...p(T0 + 10 * S, 13.701, 40), hdop: GPS_HISTORY.maxHdop, sats: GPS_HISTORY.minSats }, // on the limit -> kept
        ];
        const r = flattenTrackDocsWithStats([{ points: pts }], 0, Infinity);
        expect(r.points.map((x) => x.t)).toEqual([T0, T0 + 6 * S, T0 + 8 * S, T0 + 10 * S]);
        expect(r.stats).toEqual({ lowQuality: 2, jumps: 0 });
    });

    it("a bad fix is not the reference for the jump test", () => {
        // the poor fix is 2 km off; without the quality filter first the next good point would look like a jump
        const pts: HistoryPoint[] = [
            { ...p(T0, 13.7, 40), hdop: 9 },
            p(T0 + 2 * S, 13.72, 40),
            p(T0 + 4 * S, 13.7202, 40),
        ];
        const r = flattenTrackDocsWithStats([{ points: pts }], 0, Infinity);
        expect(r.points).toHaveLength(2);
        expect(r.stats).toEqual({ lowQuality: 1, jumps: 0 });
    });
});

describe("removeSpikes", () => {
    it("drops an out-and-back spike while parked", () => {
        const pts = [p(T0, 13.7, 0.3), p(T0 + MIN, 13.7004, 0.3), p(T0 + 2 * MIN, 13.70001, 0.3)]; // B ~44 m off
        const r = removeSpikes(pts);
        expect(r.spikes).toBe(1);
        expect(r.points.map((x) => x.t)).toEqual([T0, T0 + 2 * MIN]);
    });

    it("keeps straight driving, fast driving and a real right-angle turn", () => {
        const straight = drive(T0, 13.7, 30);
        expect(removeSpikes(straight).spikes).toBe(0);
        const fast = Array.from({ length: 20 }, (_, i) => p(T0 + i * 2 * S, 13.7 + i * 0.0005, 100)); // ~55 m / 2 s
        expect(removeSpikes(fast).spikes).toBe(0);
        // 20 km/h, ~11 m per point: north then east
        const north = Array.from({ length: 10 }, (_, i) => p(T0 + i * 2 * S, 13.7 + i * 0.0001, 20));
        const east = Array.from({ length: 10 }, (_, i) =>
            p(T0 + (10 + i) * 2 * S, 13.7009, 20, 100.5 + (i + 1) * 0.0001),
        );
        expect(removeSpikes([...north, ...east]).spikes).toBe(0);
    });

    it("keeps a real out-and-back when fixes are missing in between (dead-end soi / U-turn at a gate)", () => {
        // A at the soi mouth, B at the turn-around 80 m in (slowed to turn), C back near A; 30 s holes
        const pts = [p(T0, 13.7, 20), p(T0 + 30 * S, 13.70072, 1), p(T0 + 60 * S, 13.70009, 20)];
        expect(removeSpikes(pts).spikes).toBe(0);
    });

    it("drops a short spike while moving slowly", () => {
        const pts = [p(T0, 13.7, 6), p(T0 + 2 * S, 13.7004, 6), p(T0 + 4 * S, 13.70003, 6)]; // B ~44 m off for 2 s
        expect(removeSpikes(pts).spikes).toBe(1);
    });

    it("keeps a parked out-and-back spread over more than spikeParkedMaxGapMs", () => {
        const pts = [p(T0, 13.7, 0.3), p(T0 + 3 * MIN, 13.7004, 0.3), p(T0 + 6 * MIN - S, 13.70001, 0.3)];
        expect(3 * MIN).toBeGreaterThan(GPS_HISTORY.spikeParkedMaxGapMs);
        expect(removeSpikes(pts).spikes).toBe(0);
    });

    it("does not treat the two ends of a data gap as a spike", () => {
        const pts = [p(T0, 13.7, 0), p(T0 + 30 * MIN, 13.701, 0), p(T0 + 31 * MIN, 13.70001, 0)];
        expect(removeSpikes(pts).spikes).toBe(0);
    });
});

describe("buildDrawPath", () => {
    it("draws parked wobble as one point and leaves moving points alone", () => {
        const a = drive(T0, 13.7, 10);
        const lastA = a[a.length - 1];
        // 2 s points standing still next to a building, wobbling ±20 m (pairs up to 40 m apart)
        const wobble = Array.from({ length: 40 }, (_, i) =>
            p(lastA.t + (i + 1) * 2 * S, lastA.lat + (i % 2 ? 0.00018 : -0.00018), 0.5, 100.5 + (i % 3) * 0.0001),
        );
        const pts = [...a, ...wobble];
        const path = buildDrawPath(pts, []);
        expect(path).toHaveLength(pts.length);
        const drawn = new Set(path.slice(a.length).map((x) => `${x.lat},${x.lng}`));
        expect(drawn.size).toBe(1);
        for (let i = 0; i < a.length; i++) expect(path[i]).toEqual(a[i]);
        // the measured points are untouched
        expect(pts[a.length].lat).toBe(wobble[0].lat);
    });

    it("puts the points of a stop on the stop marker", () => {
        const a = drive(T0, 13.7, 30);
        const lastA = a[a.length - 1];
        const stop = park(lastA.t + 2 * S, lastA.lat, 10);
        const pts = [...a, ...stop];
        const stops = detectStops(pts);
        const path = buildDrawPath(pts, stops);
        for (let k = stops[0].startIdx; k <= stops[0].endIdx; k++) {
            expect(path[k].lat).toBe(stops[0].lat);
            expect(path[k].lng).toBe(stops[0].lng);
        }
    });

    it("does not collapse slow creeping traffic into one point", () => {
        const creep = Array.from({ length: 300 }, (_, i) => p(T0 + i * 2 * S, 13.7 + i * 0.00001, 2)); // ~333 m
        const path = buildDrawPath(creep, detectStops(creep));
        expect(distanceM(path[0], path[path.length - 1])).toBeGreaterThan(250);
    });
});

describe("computeRouteDay cleaning", () => {
    it("does not add parked wobble to the distance and reports what it filtered", () => {
        const a = drive(T0, 13.7, 31); // ~0.66 km
        const lastA = a[a.length - 1];
        const wobble = Array.from({ length: 60 }, (_, i) =>
            p(lastA.t + (i + 1) * 2 * S, lastA.lat + (i % 2 ? 0.00018 : -0.00018), 0.5),
        ); // 40 m back and forth every 2 s = ~2.4 km if drawn raw
        const bad = { ...p(lastA.t + 200 * S, 13.75, 0.5), hdop: 12 };
        const day = computeRouteDay([{ points: [...a, ...wobble, bad] }], 0, Infinity);
        expect(day.path).toHaveLength(day.points.length);
        expect(day.summary.distanceKm).toBeGreaterThan(0.6);
        expect(day.summary.distanceKm).toBeLessThan(0.75);
        expect(day.filtered.lowQuality).toBe(1);
        expect(day.filtered.spikes).toBeGreaterThan(0); // the 40 m back-and-forth also reads as spikes
        expect(day.summary.filteredCount).toBe(day.filtered.lowQuality + day.filtered.jumps + day.filtered.spikes);
    });

    it("a data gap bridged inside a stop adds no straight-line distance (both ends sit on the marker)", () => {
        const before = park(T0, 13.7, 2);
        const after = park(T0 + 40 * MIN, 13.70027, 2); // device off 38 min, ~30 m away
        const day = computeRouteDay([{ points: [...before, ...after] }], 0, Infinity);
        expect(day.summary.stopCount).toBe(1);
        expect(day.summary.gapCount).toBe(1);
        expect(day.summary.gapStraightKm).toBe(0);
        expect(day.summary.distanceKm).toBe(0);
    });

    it("puts the stop marker at the median, so one stray fix does not drag it", () => {
        const pts = park(T0, 13.7, 4); // 5 fixes, ±4.4 m wobble
        pts[2] = { ...pts[2], lat: 13.70038 }; // one fix ~42 m off (still inside the 50 m stop radius)
        const stops = detectStops(pts);
        expect(stops).toHaveLength(1);
        // median ≈ 4.4 m from the true spot; a mean would be ≈ 8.4 m
        expect(distanceM(stops[0], { lat: 13.7, lng: 100.5 })).toBeLessThan(6);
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
