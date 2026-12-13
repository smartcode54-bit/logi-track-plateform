"use client";

import { useMemo } from "react";

import { useLanguage } from "@/context/language";
import { apiErrorText } from "@/lib/apiError";
import { computeRouteDay, dayWindow, type RouteDay } from "@/lib/gpsHistory";
import { useStopPlaces, useTrackDocs } from "../api/gpsHistory";

/**
 * One truck's Bangkok day of `gps_tracks` (read once per truck/date, `['gpsTracks', truck, date]`) and the route
 * derived from it by `lib/gpsHistory.ts`. Changing the time range reuses the fixes and resolves the resulting stops.
 */
export function useRouteHistory(truckId: string, dateStr: string, from: string, to: string) {
    const { t } = useLanguage();
    const tracks = useTrackDocs(truckId, dateStr);
    const docs = tracks.data?.docs ?? null;

    const day: RouteDay | null = useMemo(() => {
        if (!docs) return null;
        const { fromMs, toMs } = dayWindow(dateStr, from, to);
        return computeRouteDay(docs, fromMs, toMs);
    }, [docs, dateStr, from, to]);

    const stopPlaces = useStopPlaces(day?.stops);

    return {
        day,
        stopPlaces,
        plate: tracks.data?.plate ?? null,
        loading: truckId !== "" && tracks.isPending,
        error: tracks.isError ? apiErrorText(tracks.error, t) : null,
    };
}
