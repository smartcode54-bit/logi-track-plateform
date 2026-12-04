import { z } from "zod";

/**
 * GPS tracker device (ADR 0033, ADR 0034). Go re-validates everything (`internal/fleet/gps`); this is the
 * form-side check.
 */

/** IMEI = 15 digits with a Luhn check digit — mirrors Go `gps.ValidIMEI`. */
export function isValidImei(value: string): boolean {
    if (!/^\d{15}$/.test(value)) return false;
    let sum = 0;
    for (let i = 0; i < 15; i++) {
        let d = value.charCodeAt(i) - 48;
        if (i % 2 === 1) {
            d *= 2;
            if (d > 9) d -= 9;
        }
        sum += d;
    }
    return sum % 10 === 0;
}

export const GPS_DEVICE_LABEL_MAX = 60;

/**
 * Built with the caller's `t` so messages are already translated — the shared onInvalid toast
 * (lib/formInvalidHandler.ts) prints the message verbatim.
 */
export function gpsDeviceFormSchema(t: (key: string) => string) {
    return z.object({
        imei: z
            .string()
            .trim()
            .refine(isValidImei, t("gpsDevices.validation.imei")),
        label: z.string().trim().max(GPS_DEVICE_LABEL_MAX, t("gpsDevices.validation.labelTooLong")),
        /** "" = not bound to a truck yet. */
        truckId: z.string(),
    });
}

export type GpsDeviceFormValues = z.infer<ReturnType<typeof gpsDeviceFormSchema>>;

export type GpsDeviceStatus = "active" | "disabled";
export type GpsDeviceMode = "moving" | "parked";

/** What the device reported on its last request (sanitized server-side). */
export interface GpsDeviceLastStatus {
    vbat: number | null;
    vbatMin: number | null;
    gps: number | null;
    net: number | null;
    rsrp: number | null;
    modemDrops: number | null;
    backlog: number | null;
    droppedBatches: number | null;
    mode: GpsDeviceMode | null;
    uptimeS: number | null;
    bootReason: string | null;
}

export interface GpsDevice {
    /** The Go row id (routes are keyed by it; the IMEI stays the device's own id). */
    id: string;
    imei: string;
    label: string;
    truckId: string | null;
    truckLicensePlate: string;
    status: GpsDeviceStatus;
    createdAt: Date | null;
    keyRotatedAt: Date | null;
    lastSeenAt: Date | null;
    lastPointAt: Date | null;
    fwVersion: string | null;
    lastStatus: GpsDeviceLastStatus | null;
}
