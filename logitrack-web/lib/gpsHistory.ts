/**
 * Route history from our GPS trackers (spec gps-route-history, ADR 0032).
 *
 * Pure: no Firestore, no React. The page loads `gps_tracks` for one truck + Thai day and everything
 * shown (route segments, data gaps, distance, stops, summary, slider lookup) comes from here — the UI
 * must not recompute any of it.
 */

/** One GPS point, time in epoch ms. */
export interface HistoryPoint {
    t: number;
    lat: number;
    lng: number;
    /** km/h */
    spd: number;
    /** degrees */
    crs: number;
    /** Horizontal dilution of precision from the tracker; null/absent = unknown (kept). */
    hdop?: number | null;
    /** Satellites used for the fix; null/absent = unknown (kept). */
    sats?: number | null;
}

/** The part of a `gps_tracks` doc this module needs (points already converted to epoch ms). */
export interface TrackDocPoints {
    points: HistoryPoint[];
}

export interface Gap {
    /** Index of the last point before the gap. */
    fromIdx: number;
    /** Index of the first point after the gap. */
    toIdx: number;
    startMs: number;
    endMs: number;
    /** Straight-line distance across the gap — shown, never added to the day's distance. */
    straightM: number;
}

export interface Segment {
    /** Inclusive point indexes into the flattened array. */
    startIdx: number;
    endIdx: number;
}

export interface Stop {
    startIdx: number;
    endIdx: number;
    startMs: number;
    endMs: number;
    durationMs: number;
    lat: number;
    lng: number;
}

export interface Place {
    label: string;
    lat: number;
    lng: number;
}

export interface DaySummary {
    pointCount: number;
    firstMs: number | null;
    lastMs: number | null;
    distanceKm: number;
    drivingMs: number;
    stoppedMs: number;
    maxSpeedKmh: number;
    stopCount: number;
    gapCount: number;
    gapMs: number;
    gapStraightKm: number;
    /** Points removed as inaccurate (low quality + jumps + spikes) — shown, never hidden. */
    filteredCount: number;
}

/** Why points were removed before anything was computed. */
export interface FilterStats {
    /** HDOP above maxHdop or fewer than minSats satellites. */
    lowQuality: number;
    /** Implied speed from the previous kept point above jumpSpeedKmh. */
    jumps: number;
    /** Out-and-back spikes (far from both neighbours, which are close to each other). */
    spikes: number;
}

/** Every threshold in one place (spec §9: tune after real data). */
export const GPS_HISTORY = {
    /** Points further apart than this are a data gap: dashed line, not counted as distance. */
    maxGapMs: 5 * 60_000,
    /** Below this a pair of points is "standing still" for distance jitter and stop detection. */
    stillSpeedKmh: 3,
    /** Standing-still pairs closer than this are GPS wobble, not distance. */
    jitterM: 15,
    /** A stop: slow points within this radius of where the stop began ... */
    stopRadiusM: 50,
    /** ... lasting at least this long. */
    stopMinMs: 3 * 60_000,
    /** A data gap whose two ends are this close is part of the same stop (device off while parked). */
    stopGapMergeM: 100,
    /** A stop is named after the nearest hub within this distance. */
    placeMaxM: 300,
    /** Implied speed above this between consecutive points = a GPS jump; the point is dropped. */
    jumpSpeedKmh: 200,
    /** Points with HDOP above this are dropped (accuracy ≈ HDOP × 4 m, so 5 ≈ 20 m). Unknown HDOP is kept. */
    maxHdop: 5,
    /** Points computed from fewer satellites than this are dropped (< 4 = no 3D fix). Unknown is kept. */
    minSats: 4,
    /** A spike: a point further than this from both neighbours ... */
    spikeM: 30,
    /** ... while the two neighbours are closer to each other than this share of the shorter leg ... */
    spikeReturnRatio: 0.5,
    /**
     * ... and both legs are this short in time. A multipath spike lasts a few seconds (2 s sampling,
     * allows a few dropped fixes); over a longer hole a real out-and-back (dead-end soi, U-turn at a
     * customer gate) looks the same, so it is kept.
     */
    spikeMaxGapMs: 10_000,
    /**
     * Exception: when A, B and C all report standing still (parked mode samples every 60 s), the legs
     * may be up to this long — the tracker wakes to 2 s sampling within seconds of real movement.
     */
    spikeParkedMaxGapMs: 150_000,
    /**
     * Drawing + distance: consecutive standing-still points within this radius of the first one sit at
     * their median position, so parked wobble shows as one point instead of a star of lines and adds no
     * distance. Stop detection still uses the measured positions.
     */
    stillClusterM: 50,
} as const;

const EARTH_R = 6_371_000;
const D2R = Math.PI / 180;

export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
    const dLat = (b.lat - a.lat) * D2R;
    const dLng = (b.lng - a.lng) * D2R;
    const h =
        Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_R * Math.asin(Math.sqrt(Math.min(1, h)));
}

/**
 * HDOP / satellite count say the fix is too poor to draw. Unknown values pass.
 *
 * Firmware ≤ 0.5.0 packed HDOP ≥ 25.4 and 0 satellites as "unknown", so on data from those devices the
 * very worst fixes arrive as null and pass here (the spike/jump filters are the only guard). Firmware
 * 0.5.1 sends them as numbers (encodeHdopX10 / encodeSats in track.cpp).
 */
export function isLowQuality(p: HistoryPoint): boolean {
    if (typeof p.hdop === "number" && p.hdop > GPS_HISTORY.maxHdop) return true;
    if (typeof p.sats === "number" && p.sats < GPS_HISTORY.minSats) return true;
    return false;
}

/**
 * Merge the batches of a day into one time-ordered list inside [fromMs, toMs]. A batch that started
 * before midnight keeps only its points after midnight, and vice versa. Duplicate timestamps are
 * dropped, then low-quality fixes (isLowQuality) and GPS jumps (implied speed from the previous kept
 * point > jumpSpeedKmh) — quality first, so a bad fix never becomes the reference for the jump test.
 */
export function flattenTrackDocsWithStats(
    docs: TrackDocPoints[],
    fromMs: number,
    toMs: number,
): { points: HistoryPoint[]; stats: Pick<FilterStats, "lowQuality" | "jumps"> } {
    const all: HistoryPoint[] = [];
    let sorted = true;
    for (const d of docs) {
        for (const p of d.points) {
            if (!(p.t >= fromMs && p.t <= toMs && Number.isFinite(p.lat) && Number.isFinite(p.lng))) continue;
            if (all.length && p.t < all[all.length - 1].t) sorted = false;
            all.push(p);
        }
    }
    if (!sorted) all.sort((a, b) => a.t - b.t);
    const stats = { lowQuality: 0, jumps: 0 };
    // Compact only our own reference array. The query cache keeps the original fixes.
    let kept = 0;
    let lastT = Number.NaN;
    for (const p of all) {
        if (p.t === lastT) continue;
        lastT = p.t;
        if (isLowQuality(p)) {
            stats.lowQuality++;
            continue;
        }
        const prev = all[kept - 1];
        if (prev) {
            const kmh = distanceM(prev, p) / 1000 / ((p.t - prev.t) / 3_600_000);
            if (kmh > GPS_HISTORY.jumpSpeedKmh) {
                stats.jumps++;
                continue;
            }
        }
        all[kept++] = p;
    }
    all.length = kept;
    return { points: all, stats };
}

export function flattenTrackDocs(docs: TrackDocPoints[], fromMs: number, toMs: number): HistoryPoint[] {
    return flattenTrackDocsWithStats(docs, fromMs, toMs).points;
}

/**
 * Drop out-and-back spikes: B goes when it is more than spikeM from both A and C while A and C are
 * close to each other (< spikeReturnRatio × the shorter leg), and both legs are short in time
 * (spikeMaxGapMs; spikeParkedMaxGapMs when all three report standing still). A sharp real turn does
 * not trigger: at 2 s sampling a truck moves far less than spikeM between points while turning.
 */
export function removeSpikes(points: HistoryPoint[]): { points: HistoryPoint[]; spikes: number } {
    const out: HistoryPoint[] = [];
    let spikes = 0;
    const still = (p: HistoryPoint) => p.spd < GPS_HISTORY.stillSpeedKmh;
    for (const c of points) {
        if (out.length >= 2) {
            const a = out[out.length - 2];
            const b = out[out.length - 1];
            const maxLegMs =
                still(a) && still(b) && still(c) ? GPS_HISTORY.spikeParkedMaxGapMs : GPS_HISTORY.spikeMaxGapMs;
            if (b.t - a.t <= maxLegMs && c.t - b.t <= maxLegMs) {
                const ab = distanceM(a, b);
                if (ab > GPS_HISTORY.spikeM) {
                    const bc = distanceM(b, c);
                    if (bc > GPS_HISTORY.spikeM && distanceM(a, c) < GPS_HISTORY.spikeReturnRatio * Math.min(ab, bc)) {
                        out.pop();
                        spikes++;
                    }
                }
            }
        }
        out.push(c);
    }
    return { points: out, spikes };
}

function median(values: number[]): number {
    const s = values.sort((x, y) => x - y);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Where each point is drawn (same length and order as `points`, so slider/stop indexes still match).
 * Runs of standing-still points that stay within stillClusterM of their first point sit at the run's
 * median; points inside a detected stop sit on the stop marker. Moving points are drawn as measured.
 */
export function buildDrawPath(points: HistoryPoint[], stops: Stop[]): HistoryPoint[] {
    // Most of a moving day is drawn as measured. Copy only displaced fixes.
    const path = points.slice();
    const still = (p: HistoryPoint) => p.spd < GPS_HISTORY.stillSpeedKmh;
    let i = 0;
    while (i < points.length) {
        if (!still(points[i])) {
            i++;
            continue;
        }
        let j = i;
        while (
            j + 1 < points.length &&
            still(points[j + 1]) &&
            points[j + 1].t - points[j].t <= GPS_HISTORY.maxGapMs &&
            distanceM(points[i], points[j + 1]) <= GPS_HISTORY.stillClusterM
        ) {
            j++;
        }
        if (j > i) {
            const run = points.slice(i, j + 1);
            const lat = median(run.map((p) => p.lat));
            const lng = median(run.map((p) => p.lng));
            for (let k = i; k <= j; k++) {
                path[k] = { ...points[k], lat, lng };
            }
        }
        i = j + 1;
    }
    for (const s of stops) {
        for (let k = s.startIdx; k <= s.endIdx; k++) {
            path[k] = { ...points[k], lat: s.lat, lng: s.lng };
        }
    }
    return path;
}

/** Split where consecutive points are more than maxGapMs apart. */
export function splitSegments(
    points: HistoryPoint[],
    maxGapMs: number = GPS_HISTORY.maxGapMs,
): { segments: Segment[]; gaps: Gap[] } {
    const segments: Segment[] = [];
    const gaps: Gap[] = [];
    if (points.length === 0) return { segments, gaps };
    let start = 0;
    for (let i = 1; i < points.length; i++) {
        if (points[i].t - points[i - 1].t > maxGapMs) {
            segments.push({ startIdx: start, endIdx: i - 1 });
            gaps.push({
                fromIdx: i - 1,
                toIdx: i,
                startMs: points[i - 1].t,
                endMs: points[i].t,
                straightM: distanceM(points[i - 1], points[i]),
            });
            start = i;
        }
    }
    segments.push({ startIdx: start, endIdx: points.length - 1 });
    return { segments, gaps };
}

/** Distance along one segment, skipping GPS wobble while standing still. */
export function segmentDistanceM(points: HistoryPoint[], seg: Segment): number {
    let total = 0;
    for (let i = seg.startIdx + 1; i <= seg.endIdx; i++) {
        const a = points[i - 1];
        const b = points[i];
        const d = distanceM(a, b);
        if (a.spd < GPS_HISTORY.stillSpeedKmh && b.spd < GPS_HISTORY.stillSpeedKmh && d < GPS_HISTORY.jitterM) continue;
        total += d;
    }
    return total;
}

/**
 * Stops: a run of slow points that stays within stopRadiusM of where it began and lasts at least
 * stopMinMs. A data gap inside the run is bridged when its two ends are within stopGapMergeM (the
 * device went quiet while parked) — the gap time then counts as stopped time.
 */
export function detectStops(points: HistoryPoint[]): Stop[] {
    const stops: Stop[] = [];
    const slow = (p: HistoryPoint) => p.spd < GPS_HISTORY.stillSpeedKmh;
    let i = 0;
    while (i < points.length) {
        if (!slow(points[i])) {
            i++;
            continue;
        }
        const anchor = points[i];
        let j = i;
        while (j + 1 < points.length) {
            const cur = points[j];
            const next = points[j + 1];
            if (!slow(next)) break;
            const gap = next.t - cur.t > GPS_HISTORY.maxGapMs;
            if (gap) {
                if (distanceM(cur, next) > GPS_HISTORY.stopGapMergeM) break;
            } else if (distanceM(anchor, next) > GPS_HISTORY.stopRadiusM) {
                break;
            }
            j++;
        }
        const durationMs = points[j].t - points[i].t;
        if (durationMs >= GPS_HISTORY.stopMinMs) {
            // median, not mean: one stray fix inside the stop must not drag the marker off
            const run = points.slice(i, j + 1);
            stops.push({
                startIdx: i,
                endIdx: j,
                startMs: points[i].t,
                endMs: points[j].t,
                durationMs,
                lat: median(run.map((p) => p.lat)),
                lng: median(run.map((p) => p.lng)),
            });
        }
        i = j + 1;
    }
    return stops;
}

/**
 * @param path  where each point is drawn (buildDrawPath) — distance is measured along it, so parked
 *              wobble adds nothing; defaults to the measured points
 */
export function summarizeDay(
    points: HistoryPoint[],
    segments: Segment[],
    gaps: Gap[],
    stops: Stop[],
    extra: { path?: HistoryPoint[]; filteredCount?: number } = {},
): DaySummary {
    const path = extra.path ?? points;
    let distance = 0;
    for (const s of segments) distance += segmentDistanceM(path, s);

    // Driving = time between consecutive points inside a segment that is not part of a stop.
    const inStop = new Uint8Array(points.length);
    for (const s of stops) for (let k = s.startIdx; k <= s.endIdx; k++) inStop[k] = 1;
    let drivingMs = 0;
    for (const s of segments) {
        for (let k = s.startIdx + 1; k <= s.endIdx; k++) {
            if (inStop[k - 1] && inStop[k]) continue;
            drivingMs += points[k].t - points[k - 1].t;
        }
    }

    let maxSpeed = 0;
    for (const p of points) if (p.spd > maxSpeed) maxSpeed = p.spd;

    return {
        pointCount: points.length,
        firstMs: points.length ? points[0].t : null,
        lastMs: points.length ? points[points.length - 1].t : null,
        distanceKm: distance / 1000,
        drivingMs,
        stoppedMs: stops.reduce((sum, s) => sum + s.durationMs, 0),
        maxSpeedKmh: maxSpeed,
        stopCount: stops.length,
        gapCount: gaps.length,
        gapMs: gaps.reduce((sum, g) => sum + (g.endMs - g.startMs), 0),
        gapStraightKm: gaps.reduce((sum, g) => sum + g.straightM, 0) / 1000,
        filteredCount: extra.filteredCount ?? 0,
    };
}

/** Nearest known place within maxM, or null. */
export function nearestPlace(
    lat: number,
    lng: number,
    places: Place[],
    maxM: number = GPS_HISTORY.placeMaxM,
): (Place & { distanceM: number }) | null {
    let best: (Place & { distanceM: number }) | null = null;
    for (const p of places) {
        if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
        const d = distanceM({ lat, lng }, p);
        if (d <= maxM && (!best || d < best.distanceM)) best = { ...p, distanceM: d };
    }
    return best;
}

/** Index of the point closest in time to tMs (binary search; points sorted by t). -1 when empty. */
export function pointIndexAtTime(points: HistoryPoint[], tMs: number): number {
    if (points.length === 0) return -1;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (points[mid].t < tMs) lo = mid + 1;
        else hi = mid;
    }
    if (lo > 0 && Math.abs(points[lo - 1].t - tMs) <= Math.abs(points[lo].t - tMs)) return lo - 1;
    return lo;
}

/** Everything the page shows for one day, computed once. */
export interface RouteDay {
    /** Measured points after filtering (time, speed, slider). */
    points: HistoryPoint[];
    /** Where each point is drawn — same indexes as `points` (map line, arrows, slider marker). */
    path: HistoryPoint[];
    segments: Segment[];
    gaps: Gap[];
    stops: Stop[];
    filtered: FilterStats;
    summary: DaySummary;
}

export function computeRouteDay(docs: TrackDocPoints[], fromMs: number, toMs: number): RouteDay {
    const flat = flattenTrackDocsWithStats(docs, fromMs, toMs);
    const { points, spikes } = removeSpikes(flat.points);
    const filtered: FilterStats = { ...flat.stats, spikes };
    const split = splitSegments(points);
    const { segments } = split;
    const stops = detectStops(points);
    const path = buildDrawPath(points, stops);
    // Straight line across each gap as drawn: a gap bridged inside a stop has both ends on the marker.
    const gaps = split.gaps.map((g) => ({ ...g, straightM: distanceM(path[g.fromIdx], path[g.toIdx]) }));
    const filteredCount = filtered.lowQuality + filtered.jumps + filtered.spikes;
    return {
        points,
        path,
        segments,
        gaps,
        stops,
        filtered,
        summary: summarizeDay(points, segments, gaps, stops, { path, filteredCount }),
    };
}

// ---------- Thai day helpers ----------
const BANGKOK_OFFSET_MS = 7 * 3_600_000; // no DST in Thailand

/** "YYYY-MM-DD" + "HH:mm" (Thai time) → epoch ms. */
export function bangkokMs(dateStr: string, hhmm: string = "00:00"): number {
    return Date.parse(`${dateStr}T${hhmm}:00+07:00`);
}

/** Thai calendar day of an epoch ms, "YYYY-MM-DD". */
export function bangkokDateStr(ms: number): string {
    return new Date(ms + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
}

/** "HH:mm:ss" in Thai time. */
export function bangkokTimeStr(ms: number): string {
    return new Date(ms + BANGKOK_OFFSET_MS).toISOString().slice(11, 19);
}

/** Inclusive window for a Thai day and optional from/to times ("HH:mm"); to "23:59" covers to 23:59:59.999. */
export function dayWindow(dateStr: string, from: string = "00:00", to: string = "23:59"): { fromMs: number; toMs: number } {
    return { fromMs: bangkokMs(dateStr, from), toMs: bangkokMs(dateStr, to) + 59_999 };
}
