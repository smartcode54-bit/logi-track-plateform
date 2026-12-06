/**
 * Reads of the GPS route history page over Go (spec gps-route-history, ADR 0034; `fleet:view_gps_history`):
 *
 * - `['gpsTracks', truckId, date]`: `GET /v1/gps/tracks?truckId&date` — every batch of one truck that can hold
 *   points on the Bangkok day `date` (first point from 10 min before the day to its end), raw points in wire order.
 *   Read once per truck/day (no refetch: a past day does not change, today is reloaded on demand);
 * - the device list (`['gpsDevices']`, `GET /v1/gps-devices`) names the trucks that carry a tracker;
 * - the hub cache (`['hubs']`) names the stops.
 *
 * The route itself (cleaning, gaps, distance, stops) is `lib/gpsHistory.ts`, as on main.
 */
import { useQuery } from "@tanstack/react-query";

import { hubsQueryOptions, type HubDTO } from "@/features/hubs/api/hubs";
import { selectHubLabel } from "@/features/hubs/api/selectors";
import { goFetch } from "@/lib/goFetch";
import type { HistoryPoint, Place, TrackDocPoints } from "@/lib/gpsHistory";
import { QUERY_POLICY, queryKeys } from "@/lib/queryKeys";

export const GPS_TRACKS_PATH = "/v1/gps/tracks";

/** A stored point: [tUnixSec, lat, lng, speedKmh, courseDeg, hdop|null, sats|null]. */
export type WirePoint = [number, number, number, number, number, number | null, number | null];

/** `GET /v1/gps/tracks` item (Go `gps.Track`). */
export interface TrackDTO {
    firstAt: string;
    lastAt: string;
    mode: "moving" | "parked";
    /** The plate the batch was recorded on (frozen at ingest). */
    truckLicensePlate: string | null;
    points: WirePoint[];
}

/** One truck's day: the batches as `lib/gpsHistory` reads them, and the plate they were recorded on. */
export interface TrackDay {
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

export function useTrackDocs(truckId: string, date: string) {
    return useQuery({
        queryKey: queryKeys.gpsTracks(truckId, date),
        queryFn: async ({ signal }): Promise<TrackDay> => {
            const tracks = await goFetch<TrackDTO[]>(GPS_TRACKS_PATH, { signal, query: { truckId, date } });
            return { docs: trackDocsFromDTO(tracks), plate: tracks.findLast((tr) => tr.truckLicensePlate)?.truckLicensePlate ?? null };
        },
        ...QUERY_POLICY.entity,
        enabled: truckId !== "" && date !== "",
    });
}

const NO_PLACES: Place[] = [];

function placesOf(hubs: HubDTO[]): Place[] {
    return hubs.flatMap((h): Place[] =>
        h.latitude !== null && h.longitude !== null && !(h.latitude === 0 && h.longitude === 0)
            ? [{ label: selectHubLabel(h), lat: h.latitude, lng: h.longitude }]
            : [],
    );
}

/** Hubs with coordinates, labelled for display — they name the stops (a failed read only leaves coordinates). */
export function usePlaces(): Place[] {
    const { data } = useQuery({ ...hubsQueryOptions, select: placesOf });
    return data ?? NO_PLACES;
}
