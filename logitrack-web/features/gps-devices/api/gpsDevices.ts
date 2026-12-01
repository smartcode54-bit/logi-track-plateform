"use client";

/**
 * GPS tracker devices (ADR 0032). Reads `gps_devices` directly (admin read in rules); every write
 * goes through the admin callables in functions/src/gpsDevices.ts — the client can never write
 * these docs and never sees a key hash.
 */

import { collection, onSnapshot, Timestamp, type Unsubscribe } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { db, functions } from "@/firebase/client";
import { COLLECTIONS } from "@/lib/collections";
import type {
    GpsDevice,
    GpsDeviceLastStatus,
    GpsDeviceMode,
    GpsDeviceStatus,
} from "@/validate/gpsDeviceSchema";

function toDate(v: unknown): Date | null {
    return v instanceof Timestamp ? v.toDate() : null;
}

function num(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function toLastStatus(v: unknown): GpsDeviceLastStatus | null {
    if (!v || typeof v !== "object") return null;
    const s = v as Record<string, unknown>;
    const mode: GpsDeviceMode | null = s.mode === "moving" || s.mode === "parked" ? s.mode : null;
    return {
        vbat: num(s.vbat),
        vbatMin: num(s.vbatMin),
        gps: num(s.gps),
        net: num(s.net),
        rsrp: num(s.rsrp),
        modemDrops: num(s.modemDrops),
        backlog: num(s.backlog),
        droppedBatches: num(s.droppedBatches),
        mode,
        uptimeS: num(s.uptimeS),
        bootReason: typeof s.bootReason === "string" ? s.bootReason : null,
    };
}

function toDevice(id: string, d: Record<string, unknown>): GpsDevice {
    const status: GpsDeviceStatus = d.status === "disabled" ? "disabled" : "active";
    return {
        imei: typeof d.imei === "string" ? d.imei : id,
        label: typeof d.label === "string" ? d.label : "",
        truckId: typeof d.truckId === "string" && d.truckId ? d.truckId : null,
        truckLicensePlate: typeof d.truckLicensePlate === "string" ? d.truckLicensePlate : "",
        status,
        createdAt: toDate(d.createdAt),
        keyRotatedAt: toDate(d.keyRotatedAt),
        lastSeenAt: toDate(d.lastSeenAt),
        lastPointAt: toDate(d.lastPointAt),
        fwVersion: typeof d.fwVersion === "string" ? d.fwVersion : null,
        lastStatus: toLastStatus(d.lastStatus),
    };
}

/** Live list of all devices, sorted by label then IMEI. */
export function subscribeGpsDevices(
    onData: (devices: GpsDevice[]) => void,
    onError: (e: Error) => void,
): Unsubscribe {
    return onSnapshot(
        collection(db, COLLECTIONS.GPS_DEVICES),
        (snap) => {
            const list = snap.docs.map((doc) => toDevice(doc.id, doc.data()));
            list.sort((a, b) => (a.label || a.imei).localeCompare(b.label || b.imei) || a.imei.localeCompare(b.imei));
            onData(list);
        },
        onError,
    );
}

export interface IssuedKey {
    imei: string;
    /** Plaintext device key — returned once by the server, never stored. Show it, then drop it. */
    key: string;
}

export async function registerGpsDevice(input: { imei: string; label: string; truckId: string | null }): Promise<IssuedKey> {
    const fn = httpsCallable<typeof input, IssuedKey>(functions, "registerGpsDevice");
    return (await fn(input)).data;
}

export async function rotateGpsDeviceKey(imei: string): Promise<IssuedKey> {
    const fn = httpsCallable<{ imei: string }, IssuedKey>(functions, "rotateGpsDeviceKey");
    return (await fn({ imei })).data;
}

export async function updateGpsDevice(input: {
    imei: string;
    label?: string;
    /** null = unbind from its truck; omit = unchanged. */
    truckId?: string | null;
    status?: GpsDeviceStatus;
}): Promise<void> {
    const fn = httpsCallable<typeof input, { imei: string; changed: boolean }>(functions, "updateGpsDevice");
    await fn(input);
}
