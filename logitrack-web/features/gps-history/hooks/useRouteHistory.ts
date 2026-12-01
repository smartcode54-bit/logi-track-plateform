"use client";

import { useEffect, useMemo, useState } from "react";
import { computeRouteDay, dayWindow, nearestPlace, type Place, type RouteDay, type TrackDocPoints } from "@/lib/gpsHistory";
import { fetchPlaces, fetchTrackDocsForDay } from "../api/gpsHistory";

interface LoadResult {
    /** `${truckId}|${dateStr}` the result belongs to. */
    key: string;
    docs: TrackDocPoints[] | null;
    error: string | null;
}

/**
 * Loads one truck's Thai day of `gps_tracks` (once per truck/date) and derives the route.
 * Changing from/to only re-filters in memory. Results are keyed by truck|date, so a stale
 * response for a previous selection is never shown.
 */
export function useRouteHistory(truckId: string, dateStr: string, from: string, to: string) {
    const key = truckId && dateStr ? `${truckId}|${dateStr}` : "";
    const [result, setResult] = useState<LoadResult>({ key: "", docs: null, error: null });
    const [places, setPlaces] = useState<Place[]>([]);

    useEffect(() => {
        fetchPlaces()
            .then(setPlaces)
            .catch((e) => console.error("[GpsHistory] hubs", e)); // non-fatal: stops show coordinates
    }, []);

    useEffect(() => {
        if (!key) return;
        let cancelled = false;
        fetchTrackDocsForDay(truckId, dateStr)
            .then((docs) => {
                if (!cancelled) setResult({ key, docs, error: null });
            })
            .catch((e: unknown) => {
                console.error("[GpsHistory] load failed", e);
                if (!cancelled) setResult({ key, docs: null, error: e instanceof Error ? e.message : String(e) });
            });
        return () => {
            cancelled = true;
        };
    }, [key, truckId, dateStr]);

    const current = key !== "" && result.key === key;
    const docs = current ? result.docs : null;
    const error = current ? result.error : null;
    const loading = key !== "" && !current;

    const day: RouteDay | null = useMemo(() => {
        if (!docs) return null;
        const { fromMs, toMs } = dayWindow(dateStr, from, to);
        return computeRouteDay(docs, fromMs, toMs);
    }, [docs, dateStr, from, to]);

    const stopPlaces: (string | null)[] = useMemo(
        () => (day ? day.stops.map((s) => nearestPlace(s.lat, s.lng, places)?.label ?? null) : []),
        [day, places],
    );

    return { day, stopPlaces, loading, error };
}
