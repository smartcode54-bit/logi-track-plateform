"use client";

/**
 * GPS route history over Go (spec gps-route-history, ADR 0034; `fleet:view_gps_history`): pick a truck and a Bangkok
 * day, see the cleaned route, its stops and distance, and scrub through the day with the time slider. The selection
 * lives in the URL (`?truck&date&from&to`, R12), so a refresh or a shared link opens the same view.
 */
import { useCallback, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";

import { useLanguage } from "@/context/language";
import { PageHeader } from "@/components/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useGpsDevices } from "@/features/gps-devices/api/gpsDevices";
import { bangkokDateStr, type RouteDay } from "@/lib/gpsHistory";

import { useRouteHistory } from "../hooks/useRouteHistory";
import { RouteHistoryFilters, type DeviceTruck } from "./RouteHistoryFilters";
import { RouteHistoryMap } from "./RouteHistoryMap";
import { RouteSummaryCards } from "./RouteSummaryCards";
import { StopsTable } from "./StopsTable";
import { TimeSlider } from "./TimeSlider";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^\d{2}:\d{2}$/;

export function GpsHistoryPage() {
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

    // Non-fatal when it fails: the picker only loses the "has tracker" mark and the quick picks.
    const devices = useGpsDevices();
    const deviceTrucks = useMemo(() => {
        const map = new Map<string, DeviceTruck>();
        for (const d of devices.data ?? []) if (d.truckId) map.set(d.truckId, { plate: d.truckLicensePlate, label: d.label || d.imei });
        return map;
    }, [devices.data]);

    const { day, stopPlaces, plate, loading, error } = useRouteHistory(truckId, date, from, to);
    const truckPlate = deviceTrucks.get(truckId)?.plate || plate;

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

    return (
        <div className="space-y-6">
            <PageHeader title={t("nav.gpsHistory")} description={t("gpsHistory.subtitle")} />

            <Card>
                <CardContent className="pt-6">
                    <RouteHistoryFilters
                        deviceTrucks={deviceTrucks}
                        truckId={truckId}
                        truckPlate={truckPlate || null}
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
                            <CardTitle>{truckPlate || truckId}</CardTitle>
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
                            <StopsTable stops={day.stops} stopPlaces={stopPlaces} selectedIndex={focusStop} onSelect={selectStop} />
                        </CardContent>
                    </Card>
                </>
            )}
        </div>
    );
}
