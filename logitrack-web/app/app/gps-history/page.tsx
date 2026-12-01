"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2, Route } from "lucide-react";

import { useLanguage } from "@/context/language";
import { PagePermissionGuard } from "@/components/page-permission-guard";
import { CAPABILITIES } from "@/lib/capabilities";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { bangkokDateStr, type RouteDay } from "@/lib/gpsHistory";
import type { TaskTruck } from "@/features/tasks/services/taskService";
import { fetchGpsDeviceTrucks, fetchTrucks } from "@/features/gps-history/api/gpsHistory";
import { useRouteHistory } from "@/features/gps-history/hooks/useRouteHistory";
import { RouteHistoryFilters } from "@/features/gps-history/components/RouteHistoryFilters";
import { RouteHistoryMap } from "@/features/gps-history/components/RouteHistoryMap";
import { RouteSummaryCards } from "@/features/gps-history/components/RouteSummaryCards";
import { StopsTable } from "@/features/gps-history/components/StopsTable";
import { TimeSlider } from "@/features/gps-history/components/TimeSlider";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^\d{2}:\d{2}$/;

function GpsHistoryContent() {
    const { t } = useLanguage();
    const router = useRouter();
    const pathname = usePathname();
    const params = useSearchParams();

    // URL is the source of truth for the selection (R12): refresh / share keeps the view.
    const [today] = useState(() => bangkokDateStr(Date.now()));
    const truckId = params.get("truck") ?? "";
    const dateParam = params.get("date") ?? "";
    const date = DATE_RE.test(dateParam) && dateParam <= today ? dateParam : today;
    const from = HHMM_RE.test(params.get("from") ?? "") ? (params.get("from") as string) : "00:00";
    const to = HHMM_RE.test(params.get("to") ?? "") ? (params.get("to") as string) : "23:59";

    const setSelection = useCallback(
        (next: { truckId?: string; date?: string; from?: string; to?: string }) => {
            const q = new URLSearchParams(params.toString());
            const put = (k: string, v: string | undefined) => {
                if (v === undefined) return;
                if (v) q.set(k, v);
                else q.delete(k);
            };
            put("truck", next.truckId);
            put("date", next.date);
            put("from", next.from);
            put("to", next.to);
            router.replace(`${pathname}?${q.toString()}`, { scroll: false });
        },
        [params, pathname, router],
    );

    const [trucks, setTrucks] = useState<TaskTruck[]>([]);
    const [deviceTrucks, setDeviceTrucks] = useState<Map<string, string>>(new Map());
    useEffect(() => {
        fetchTrucks()
            .then(setTrucks)
            .catch((e) => console.error("[GpsHistory] trucks", e));
        fetchGpsDeviceTrucks()
            .then(setDeviceTrucks)
            .catch((e) => console.error("[GpsHistory] devices", e)); // non-fatal: list loses the "has tracker" mark
    }, []);

    const { day, stopPlaces, loading, error } = useRouteHistory(truckId, date, from, to);

    // Slider position and selected stop belong to the day they were picked on — a new day starts fresh.
    const [view, setView] = useState<{ day: RouteDay | null; cursor: number; focusStop: number | null; nonce: number }>({
        day: null,
        cursor: 0,
        focusStop: null,
        nonce: 0,
    });
    const sameDay = view.day === day;
    const cursor = sameDay ? view.cursor : 0;
    const focusStop = sameDay ? view.focusStop : null;
    const focusNonce = view.nonce;

    const setCursor = useCallback(
        (i: number) => setView((v) => ({ day, cursor: i, focusStop: v.day === day ? v.focusStop : null, nonce: v.nonce })),
        [day],
    );
    const selectStop = (i: number) => {
        if (!day) return;
        setView((v) => ({ day, cursor: day.stops[i].startIdx, focusStop: i, nonce: v.nonce + 1 }));
    };

    const hasData = !!day && day.points.length > 0;
    const truck = trucks.find((x) => x.id === truckId);

    return (
        <div className="space-y-6 p-6">
            <div>
                <h1 className="flex items-center gap-2 text-3xl font-bold tracking-tight">
                    <Route className="h-7 w-7" />
                    {t("gpsHistory.title")}
                </h1>
                <p className="mt-2 text-muted-foreground">{t("gpsHistory.subtitle")}</p>
            </div>

            <Card>
                <CardContent className="pt-6">
                    <RouteHistoryFilters
                        trucks={trucks}
                        deviceTrucks={deviceTrucks}
                        truckId={truckId}
                        date={date}
                        from={from}
                        to={to}
                        today={today}
                        onChange={setSelection}
                    />
                </CardContent>
            </Card>

            {!truckId ? (
                <p className="text-sm text-muted-foreground">{t("gpsHistory.pickTruck")}</p>
            ) : loading ? (
                <div className="flex justify-center py-16">
                    <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
                </div>
            ) : error ? (
                <Alert variant="destructive">
                    <AlertDescription>{t("gpsHistory.loadFailed", { message: error })}</AlertDescription>
                </Alert>
            ) : !hasData ? (
                <Alert>
                    <AlertDescription>
                        {t("gpsHistory.empty")}
                        {!deviceTrucks.has(truckId) && ` ${t("gpsHistory.emptyNoDevice")}`}
                    </AlertDescription>
                </Alert>
            ) : (
                <>
                    <RouteSummaryCards summary={day.summary} />
                    <Card>
                        <CardHeader>
                            <CardTitle>{truck?.licensePlate || truckId}</CardTitle>
                            <CardDescription>{t("gpsHistory.map.hint")}</CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <RouteHistoryMap
                                day={day}
                                stopPlaces={stopPlaces}
                                cursorIndex={cursor}
                                focusStopIndex={focusStop}
                                focusNonce={focusNonce}
                                onPickIndex={setCursor}
                            />
                            <TimeSlider points={day.points} index={cursor} onChange={setCursor} />
                        </CardContent>
                    </Card>
                    <Card>
                        <CardHeader>
                            <CardTitle>{t("gpsHistory.stops.heading", { count: day.stops.length })}</CardTitle>
                            <CardDescription>{t("gpsHistory.stops.hint")}</CardDescription>
                        </CardHeader>
                        <CardContent>
                            <StopsTable
                                stops={day.stops}
                                stopPlaces={stopPlaces}
                                selectedIndex={focusStop}
                                onSelect={selectStop}
                            />
                        </CardContent>
                    </Card>
                </>
            )}
        </div>
    );
}

export default function GpsHistoryPage() {
    return (
        <PagePermissionGuard capability={CAPABILITIES.fleet_view_gps_history}>
            <Suspense
                fallback={
                    <div className="flex h-[50vh] items-center justify-center">
                        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
                    </div>
                }
            >
                <GpsHistoryContent />
            </Suspense>
        </PagePermissionGuard>
    );
}
