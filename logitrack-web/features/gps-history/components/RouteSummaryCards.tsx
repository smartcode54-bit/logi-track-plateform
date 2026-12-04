"use client";

import { useLanguage } from "@/context/language";
import { Card, CardContent } from "@/components/ui/card";
import { bangkokTimeStr, type DaySummary } from "@/lib/gpsHistory";
import { formatDuration } from "../utils/format";

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
    return (
        <Card>
            <CardContent className="p-4">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
                {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
            </CardContent>
        </Card>
    );
}

export function RouteSummaryCards({ summary }: { summary: DaySummary }) {
    const { t } = useLanguage();
    const period =
        summary.firstMs !== null && summary.lastMs !== null
            ? `${bangkokTimeStr(summary.firstMs).slice(0, 5)} – ${bangkokTimeStr(summary.lastMs).slice(0, 5)}`
            : "—";
    return (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat
                label={t("gpsHistory.summary.distance")}
                value={t("gpsHistory.summary.km", { km: summary.distanceKm.toFixed(1) })}
                hint={
                    summary.gapCount > 0
                        ? t("gpsHistory.summary.gapDistance", { km: summary.gapStraightKm.toFixed(1) })
                        : undefined
                }
            />
            <Stat label={t("gpsHistory.summary.driving")} value={formatDuration(summary.drivingMs, t)} />
            <Stat
                label={t("gpsHistory.summary.stopped")}
                value={formatDuration(summary.stoppedMs, t)}
                hint={t("gpsHistory.summary.stopCount", { count: summary.stopCount })}
            />
            <Stat
                label={t("gpsHistory.summary.maxSpeed")}
                value={t("gpsHistory.summary.kmh", { kmh: Math.round(summary.maxSpeedKmh) })}
            />
            <Stat
                label={t("gpsHistory.summary.period")}
                value={period}
                hint={
                    t("gpsHistory.summary.points", { count: summary.pointCount.toLocaleString() }) +
                    (summary.filteredCount > 0
                        ? ` · ${t("gpsHistory.summary.filtered", { count: summary.filteredCount.toLocaleString() })}`
                        : "")
                }
            />
            <Stat
                label={t("gpsHistory.summary.gaps")}
                value={summary.gapCount > 0 ? formatDuration(summary.gapMs, t) : t("gpsHistory.summary.noGaps")}
                hint={summary.gapCount > 0 ? t("gpsHistory.summary.gapCount", { count: summary.gapCount }) : undefined}
            />
        </div>
    );
}
