/**
 * GPS tracker devices over Go (ADR 0033, ADR 0034; `internal/fleet/gps`, migration 0032):
 *
 * - `['gpsDevices']`: `GET /v1/gps-devices` (every device of the acting tenant; a handful, no paging), refreshed
 *   every 30 s so "last report" stays live;
 * - writes: `POST /v1/gps-devices` (register; the answer carries the device key, shown once),
 *   `PATCH /v1/gps-devices/{id}` (label, truck, status; `truckId: null` unbinds) and
 *   `POST /v1/gps-devices/{id}/rotate-key`. Every write marks `['gpsDevices']` stale.
 *
 * Go keeps only sha256(key): no read returns key material, and the page drops the key once its dialog closes.
 */
import { useQuery } from "@tanstack/react-query";

import { goFetch, goPath } from "@/lib/goFetch";
import { getQueryClient } from "@/lib/queryClient";
import { QUERY_POLICY, queryKeys } from "@/lib/queryKeys";
import type { GpsDevice, GpsDeviceLastStatus, GpsDeviceStatus } from "@/validate/gpsDeviceSchema";

export const GPS_DEVICES_PATH = "/v1/gps-devices";
/** The stale badge needs a fresh "last report": a moving tracker reports every 30 s. */
export const GPS_DEVICES_REFRESH_MS = 30_000;

/** `GET /v1/gps-devices` item (Go `gps.Device`). */
export interface GpsDeviceDTO {
    id: string;
    tenantId: string;
    imei: string;
    label: string;
    truckId: string | null;
    truckLicensePlate: string | null;
    status: GpsDeviceStatus;
    hasKey: boolean;
    keyRotatedAt: string | null;
    createdByName: string | null;
    createdAt: string;
    lastSeenAt: string | null;
    fwVersion: string | null;
    lastStatus: Partial<GpsDeviceLastStatus> | null;
    lastPointAt: string | null;
}

export interface IssuedKey {
    imei: string;
    /** Plaintext device key: returned once by Go, never stored. Show it, then drop it. */
    key: string;
}

const instant = (v: string | null | undefined): Date | null => (v ? new Date(v) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function lastStatusOf(s: GpsDeviceDTO["lastStatus"]): GpsDeviceLastStatus | null {
    if (!s) return null;
    return {
        vbat: num(s.vbat),
        vbatMin: num(s.vbatMin),
        gps: num(s.gps),
        net: num(s.net),
        rsrp: num(s.rsrp),
        modemDrops: num(s.modemDrops),
        backlog: num(s.backlog),
        droppedBatches: num(s.droppedBatches),
        mode: s.mode === "moving" || s.mode === "parked" ? s.mode : null,
        uptimeS: num(s.uptimeS),
        bootReason: typeof s.bootReason === "string" ? s.bootReason : null,
    };
}

export function deviceFromDTO(d: GpsDeviceDTO): GpsDevice {
    return {
        id: d.id,
        imei: d.imei,
        label: d.label,
        truckId: d.truckId,
        truckLicensePlate: d.truckLicensePlate ?? "",
        status: d.status === "disabled" ? "disabled" : "active",
        createdAt: instant(d.createdAt),
        keyRotatedAt: instant(d.keyRotatedAt),
        lastSeenAt: instant(d.lastSeenAt),
        lastPointAt: instant(d.lastPointAt),
        fwVersion: d.fwVersion,
        lastStatus: lastStatusOf(d.lastStatus),
    };
}

/** Sorted by label, then IMEI, as main's list. */
export function sortDevices(list: GpsDevice[]): GpsDevice[] {
    return [...list].sort((a, b) => (a.label || a.imei).localeCompare(b.label || b.imei) || a.imei.localeCompare(b.imei));
}

export function useGpsDevices() {
    return useQuery({
        queryKey: queryKeys.gpsDevices(),
        ...QUERY_POLICY.live,
        queryFn: async ({ signal }) => sortDevices((await goFetch<GpsDeviceDTO[]>(GPS_DEVICES_PATH, { signal })).map(deviceFromDTO)),
        refetchInterval: GPS_DEVICES_REFRESH_MS,
    });
}

function invalidate(): Promise<void> {
    return getQueryClient().invalidateQueries({ queryKey: queryKeys.gpsDevices() });
}

interface WithKeyDTO {
    device: GpsDeviceDTO;
    key: string;
}

export async function registerGpsDevice(input: { imei: string; label: string; truckId: string | null }): Promise<IssuedKey> {
    const out = await goFetch<WithKeyDTO>(GPS_DEVICES_PATH, { method: "POST", body: input });
    await invalidate();
    return { imei: out.device.imei, key: out.key };
}

export async function rotateGpsDeviceKey(device: Pick<GpsDevice, "id">): Promise<IssuedKey> {
    const out = await goFetch<WithKeyDTO>(goPath`/v1/gps-devices/${device.id}/rotate-key`, { method: "POST" });
    await invalidate();
    return { imei: out.device.imei, key: out.key };
}

export async function updateGpsDevice(input: {
    id: string;
    label?: string;
    /** null = unbind from its truck; omit = unchanged. */
    truckId?: string | null;
    status?: GpsDeviceStatus;
}): Promise<GpsDevice> {
    const { id, ...body } = input;
    const out = await goFetch<GpsDeviceDTO>(goPath`/v1/gps-devices/${id}`, { method: "PATCH", body });
    await invalidate();
    return deviceFromDTO(out);
}
