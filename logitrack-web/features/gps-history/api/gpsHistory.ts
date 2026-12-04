"use client";

/**
 * Reads for the GPS route history page (spec gps-route-history). Read-only; rules gate
 * `gps_tracks` / `gps_devices` on canViewGpsHistory().
 */

import { collection, getDocs, orderBy, query, Timestamp, where } from "firebase/firestore";
import { db } from "@/firebase/client";
import { COLLECTIONS } from "@/lib/collections";
import { primaryHubLabelFromFirestoreData } from "@/lib/hubDisplay";
import { bangkokMs, type HistoryPoint, type Place, type TrackDocPoints } from "@/lib/gpsHistory";
import { taskService, type TaskTruck } from "@/features/tasks/services/taskService";

/** A batch can start shortly before the day and still carry points inside it. */
const BATCH_LOOKBACK_MS = 10 * 60_000;
const DAY_MS = 24 * 3_600_000;

function toMs(v: unknown): number | null {
    if (v instanceof Timestamp) return v.toMillis();
    if (typeof v === "number" && Number.isFinite(v)) return v;
    return null;
}

function num(v: unknown, fallback = 0): number {
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** All `gps_tracks` batches of one truck that can hold points on the Thai day `dateStr`. */
export async function fetchTrackDocsForDay(truckId: string, dateStr: string): Promise<TrackDocPoints[]> {
    const dayStart = bangkokMs(dateStr);
    const q = query(
        collection(db, COLLECTIONS.GPS_TRACKS),
        where("truckId", "==", truckId),
        where("firstAt", ">=", Timestamp.fromMillis(dayStart - BATCH_LOOKBACK_MS)),
        where("firstAt", "<", Timestamp.fromMillis(dayStart + DAY_MS)),
        orderBy("firstAt", "asc"),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
        const raw = d.get("points");
        const points: HistoryPoint[] = [];
        if (Array.isArray(raw)) {
            for (const p of raw) {
                const t = toMs(p?.t);
                if (t === null || typeof p?.lat !== "number" || typeof p?.lng !== "number") continue;
                points.push({
                    t,
                    lat: p.lat,
                    lng: p.lng,
                    spd: num(p.spd),
                    crs: num(p.crs),
                    // fix quality from the tracker (null = unknown) — lib/gpsHistory drops poor fixes
                    hdop: typeof p.hdop === "number" && Number.isFinite(p.hdop) ? p.hdop : null,
                    sats: typeof p.sats === "number" && Number.isFinite(p.sats) ? p.sats : null,
                });
            }
        }
        return { points };
    });
}

/** truckId → device label, for trucks that currently have a GPS tracker bound. */
export async function fetchGpsDeviceTrucks(): Promise<Map<string, string>> {
    const snap = await getDocs(collection(db, COLLECTIONS.GPS_DEVICES));
    const map = new Map<string, string>();
    for (const d of snap.docs) {
        const truckId = d.get("truckId");
        if (typeof truckId === "string" && truckId) {
            const label = d.get("label");
            map.set(truckId, typeof label === "string" && label ? label : d.id);
        }
    }
    return map;
}

export function fetchTrucks(): Promise<TaskTruck[]> {
    return taskService.fetchTrucks();
}

/** Hubs with coordinates, labelled for display — used to name stops. */
export async function fetchPlaces(): Promise<Place[]> {
    const snap = await getDocs(collection(db, COLLECTIONS.HUBS));
    const places: Place[] = [];
    for (const d of snap.docs) {
        const data = d.data();
        const lat = Number(data.latitude ?? data.lat);
        const lng = Number(data.longitude ?? data.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
        places.push({ label: primaryHubLabelFromFirestoreData(data), lat, lng });
    }
    return places;
}
