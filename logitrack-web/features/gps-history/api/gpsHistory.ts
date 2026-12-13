/**
 * Reads of the GPS route history page over Go (spec gps-route-history, ADR 0034; `fleet:view_gps_history`):
 *
 * - `['gpsTracks', truckId, date, source]`: `GET /v1/gps/tracks?truckId&date&source` — one source per day, every batch of one truck that can hold
 *   points on the Bangkok day `date` (first point from 10 min before the day to its end), raw points in wire order.
 *   Read once per truck/day (no refetch: a past day does not change, today is reloaded on demand);
 * - the device list (`['gpsDevices']`, `GET /v1/gps-devices`) names the trucks that carry a tracker;
 * - one batched nearest-hub lookup names the stops after route cleaning.
 *
 * The route itself (cleaning, gaps, distance, stops) is `lib/gpsHistory.ts`, as on main.
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { goFetch } from "@/lib/goFetch";
import type { HistoryPoint, Stop, TrackDocPoints } from "@/lib/gpsHistory";
import { QUERY_POLICY, queryKeys } from "@/lib/queryKeys";

export type HistorySource = "auto" | "tracker" | "cartrack";

export const GPS_TRACKS_PATH = "/v1/gps/tracks";

/** A stored point: [tUnixSec, lat, lng, speedKmh, courseDeg, hdop|null, sats|null]. */
export type WirePoint = [number, number, number, number | null, number | null, number | null, number | null];

/** `GET /v1/gps/tracks` item (Go `gps.Track`). */
export interface TrackDTO {
    firstAt: string;
    lastAt: string;
    mode: "moving" | "parked" | "snapshot";
    /** The plate the batch was recorded on (frozen at ingest). */
    truckLicensePlate: string | null;
    points: WirePoint[];
}

/** One truck's day: the batches as `lib/gpsHistory` reads them, and the plate they were recorded on. */
export interface TrackDay {
    source: Exclude<HistorySource, "auto"> | null;
    docs: TrackDocPoints[];
    plate: string | null;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The wire arrays as `lib/gpsHistory` reads them (t in ms); a malformed point is skipped. */
export function trackDocsFromDTO(tracks: readonly TrackDTO[]): TrackDocPoints[] {
    return tracks.map((tr) => {
        const points: HistoryPoint[] = [];
        for (const p of tr.points ?? []) {
            if (!Array.isArray(p) || !finite(p[0]) || !finite(p[1]) || !finite(p[2])) continue;
            points.push({
                t: p[0] * 1000,
                lat: p[1],
                lng: p[2],
                spd: finite(p[3]) ? p[3] : 0,
                crs: finite(p[4]) ? p[4] : 0,
                hdop: finite(p[5]) ? p[5] : null,
                sats: finite(p[6]) ? p[6] : null,
            });
        }
        return { points };
    });
}

export function useTrackDocs(truckId: string, date: string, source: HistorySource) {
    return useQuery({
        queryKey: queryKeys.gpsTracks(truckId, date, source),
        queryFn: async ({ signal }): Promise<TrackDay> => {
            const tracks = await goFetch<TrackDTO[]>(GPS_TRACKS_PATH, { signal, query: { truckId, date, source } });
            return {
                source: tracks.length === 0 ? null : tracks[0].mode === "snapshot" ? "cartrack" : "tracker",
                docs: trackDocsFromDTO(tracks),
                plate: tracks.findLast((tr) => tr.truckLicensePlate)?.truckLicensePlate ?? null,
            };
        },
        ...QUERY_POLICY.entity,
        // One busy day is ~43,000 fixes. Release inactive days promptly and
        // avoid recursively comparing all their points on a reload.
        gcTime: 30_000,
        structuralSharing: false,
        enabled: truckId !== "" && date !== "",
    });
}

const NO_PLACES: (string | null)[] = [];

/** Send only stop coordinates. A failed lookup leaves the coordinates visible. */
export function useStopPlaces(stops: readonly Stop[] | undefined): (string | null)[] {
    const positions = useMemo(() => stops?.map(({ lat, lng }) => ({ lat, lng })) ?? [], [stops]);
    const { data } = useQuery({
        queryKey: queryKeys.hubs.stopPlaces(positions),
        enabled: positions.length > 0,
        queryFn: ({ signal }) =>
            goFetch<(string | null)[]>("/v1/gps/stop-places", {
                method: "POST",
                body: { stops: positions },
                signal,
            }),
        ...QUERY_POLICY.entity,
        gcTime: 30_000,
    });
    return data ?? NO_PLACES;
}
