/**
 * Where to draw direction-of-travel arrows on the route (spec gps-route-history, R4).
 *
 * Works in screen pixels (Leaflet layer points), so arrows stay evenly spaced at every zoom level and
 * the angle is the on-screen direction — no map-projection maths needed. Pairs where the truck is
 * standing still are skipped: parked GPS wobble would otherwise scatter arrows pointing anywhere.
 */

export interface ScreenPoint {
    x: number;
    y: number;
}

export interface ArrowPlacement {
    /** Index of the point the arrow sits on (the end of the step it describes). */
    index: number;
    /** Clockwise from screen-up (north), degrees 0–360. */
    angleDeg: number;
}

export interface ArrowOptions {
    /** Screen distance between arrows. */
    spacingPx: number;
    /** Ignore steps shorter than this (no reliable direction). */
    minStepPx: number;
    /** Safety cap per redraw. */
    maxArrows: number;
}

export const ARROW_DEFAULTS: ArrowOptions = { spacingPx: 90, minStepPx: 2, maxArrows: 400 };

/**
 * @param projected  screen position of every route point
 * @param segments   continuous runs (inclusive indexes) — arrows never span a data gap
 * @param still      still[i] = point i is standing still
 * @param visible    visible[i] = point i is inside the (padded) view; arrows only go there
 */
export function placeArrows(
    projected: ScreenPoint[],
    segments: { startIdx: number; endIdx: number }[],
    still: boolean[],
    visible: boolean[],
    opts: ArrowOptions = ARROW_DEFAULTS,
): ArrowPlacement[] {
    const out: ArrowPlacement[] = [];
    for (const seg of segments) {
        // Start half a spacing in, so the first arrow is not stacked on the start marker.
        let acc = opts.spacingPx / 2;
        for (let i = seg.startIdx + 1; i <= seg.endIdx; i++) {
            if (still[i - 1] && still[i]) continue;
            const dx = projected[i].x - projected[i - 1].x;
            const dy = projected[i].y - projected[i - 1].y;
            const step = Math.hypot(dx, dy);
            if (step < opts.minStepPx) {
                acc += step;
                continue;
            }
            acc += step;
            if (acc < opts.spacingPx) continue;
            acc = 0;
            if (!visible[i]) continue;
            // Screen y grows downward: up = -y. atan2(dx, -dy) is clockwise from up.
            const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
            out.push({ index: i, angleDeg: (angle + 360) % 360 });
            if (out.length >= opts.maxArrows) return out;
        }
    }
    return out;
}
