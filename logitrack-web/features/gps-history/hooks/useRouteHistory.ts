"use client";

import { useMemo } from "react";

import { useLanguage } from "@/context/language";
import { apiErrorText } from "@/lib/apiError";
import { computeRouteDay, dayWindow, type RouteDay } from "@/lib/gpsHistory";
import { type HistorySource, useStopPlaces, useTrackDocs } from "../api/gpsHistory";

/**
 * One truck's Bangkok day from a single source and the route
 * derived from it by `lib/gpsHistory.ts`. Changing the time range reuses the fixes and resolves the resulting stops.
 */
export function useRouteHistory(truckId: string, dateStr: string, from: string, to: string, source: HistorySource) {
    const { t } = useLanguage();
    const tracks = useTrackDocs(truckId, dateStr, source);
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
        actualSource: tracks.data?.source ?? null,
        lastUpdate: tracks.dataUpdatedAt,
        refresh: tracks.refetch,
        fetching: tracks.isFetching,
        loading: truckId !== "" && tracks.isPending,
        error: tracks.isError ? apiErrorText(tracks.error, t) : null,
    };
}
