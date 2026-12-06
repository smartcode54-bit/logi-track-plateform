"use client";

import { useLanguage } from "@/context/language";
import { bangkokTimeStr, type HistoryPoint } from "@/lib/gpsHistory";

interface Props {
    points: HistoryPoint[];
    index: number;
    onChange: (index: number) => void;
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** Drag through the day; the map marker follows (only the marker moves — the route is not redrawn). */
export function TimeSlider({ points, index, onChange }: Props) {
    const { t } = useLanguage();
    if (points.length === 0) return null;
    const i = Math.min(Math.max(index, 0), points.length - 1);
    const p = points[i];
    const dir = COMPASS[Math.round(((p.crs % 360) + 360) % 360 / 45) % 8];
    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
                <span className="text-lg font-semibold tabular-nums">{bangkokTimeStr(p.t)}</span>
                <span className="tabular-nums">{t("gpsHistory.summary.kmh", { kmh: Math.round(p.spd) })}</span>
                <span className="text-muted-foreground">{t(`gpsHistory.slider.dir.${dir}`)}</span>
            </div>
            <input
                type="range"
                min={0}
                max={points.length - 1}
                value={i}
                onChange={(e) => onChange(Number(e.target.value))}
                className="w-full accent-violet-600"
                aria-label={t("gpsHistory.slider.label")}
            />
            <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
                <span>{bangkokTimeStr(points[0].t).slice(0, 5)}</span>
                <span>{bangkokTimeStr(points[points.length - 1].t).slice(0, 5)}</span>
            </div>
        </div>
    );
}
