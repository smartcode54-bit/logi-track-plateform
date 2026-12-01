import { describe, expect, it } from "vitest";
import { placeArrows, type ScreenPoint } from "./arrows";

const line = (n: number, dx: number, dy: number): ScreenPoint[] =>
    Array.from({ length: n }, (_, i) => ({ x: 100 + i * dx, y: 100 + i * dy }));
const all = (n: number, v: boolean) => Array.from({ length: n }, () => v);
const opts = { spacingPx: 100, minStepPx: 2, maxArrows: 400 };

describe("placeArrows", () => {
    it("points the way the route goes (clockwise from up)", () => {
        const cases: [number, number, number][] = [
            [0, -10, 0], // up = north
            [10, 0, 90], // right = east
            [0, 10, 180], // down = south
            [-10, 0, 270], // left = west
            [10, -10, 45],
        ];
        for (const [dx, dy, want] of cases) {
            const pts = line(30, dx, dy);
            const arrows = placeArrows(pts, [{ startIdx: 0, endIdx: 29 }], all(30, false), all(30, true), opts);
            expect(arrows.length).toBeGreaterThan(0);
            for (const a of arrows) expect(a.angleDeg).toBeCloseTo(want, 5);
        }
    });

    it("spaces arrows by screen distance", () => {
        const pts = line(101, 10, 0); // 1000 px
        const arrows = placeArrows(pts, [{ startIdx: 0, endIdx: 100 }], all(101, false), all(101, true), opts);
        // first at 50 px, then every 100 px → 10 arrows
        expect(arrows).toHaveLength(10);
        expect(arrows[1].index - arrows[0].index).toBe(10);
    });

    it("draws nothing while standing still", () => {
        const pts = line(50, 10, 0);
        expect(placeArrows(pts, [{ startIdx: 0, endIdx: 49 }], all(50, true), all(50, true), opts)).toHaveLength(0);
    });

    it("never spans a data gap and skips off-screen points", () => {
        const pts = line(40, 10, 0);
        const segs = [
            { startIdx: 0, endIdx: 19 },
            { startIdx: 20, endIdx: 39 },
        ];
        const arrows = placeArrows(pts, segs, all(40, false), all(40, true), opts);
        expect(arrows.some((a) => a.index === 20)).toBe(false);
        const hidden = all(40, true).map((_, i) => i < 20);
        expect(placeArrows(pts, segs, all(40, false), hidden, opts).every((a) => a.index < 20)).toBe(true);
    });

    it("respects the cap", () => {
        const pts = line(1000, 10, 0);
        expect(placeArrows(pts, [{ startIdx: 0, endIdx: 999 }], all(1000, false), all(1000, true), { ...opts, maxArrows: 5 })).toHaveLength(5);
    });
});
