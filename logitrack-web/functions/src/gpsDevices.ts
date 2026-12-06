/**
 * GPS tracker device admin — ADR 0032, spec gps-tracker-telemetry-upload (R18, R19).
 *
 * The device key is generated here and returned ONCE; only sha256(key) is stored, in
 * `gps_device_keys/{imei}` which no client can read. Admin only. Same App Check stance as the other
 * admin callables the web calls (enforceAppCheck: false — auth + admin claim checked below).
 */

import * as admin from "firebase-admin";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import { generateDeviceKey, hashDeviceKey, isValidImei, vehicleLocationDocId } from "./core/gpsTrack";

const COL_GPS_DEVICES = "gps_devices";
const COL_GPS_DEVICE_KEYS = "gps_device_keys";
const COL_TRUCKS = "trucks";
const COL_VEHICLE_LOCATIONS = "vehicle_locations";
const LABEL_MAX = 60;

type DeviceStatus = "active" | "disabled";

function requireAdmin(request: CallableRequest<unknown>): { uid: string; email: string } {
    if (!request.auth) throw new HttpsError("unauthenticated", "Auth required");
    const token = request.auth.token;
    if (!(token.admin === true || token["role"] === "admin")) throw new HttpsError("permission-denied", "Admin only");
    return { uid: request.auth.uid, email: typeof token.email === "string" ? token.email : "" };
}

function requireImei(v: unknown): string {
    const imei = typeof v === "string" ? v.trim() : "";
    if (!isValidImei(imei)) throw new HttpsError("invalid-argument", "IMEI must be 15 digits with a valid check digit");
    return imei;
}

function cleanLabel(v: unknown): string {
    return typeof v === "string" ? v.trim().slice(0, LABEL_MAX) : "";
}

/** Resolve a truck id to its plate; null/"" = unbind. Unknown truck → error, never a silent unbind. */
async function resolveTruck(
    db: admin.firestore.Firestore,
    truckId: unknown,
): Promise<{ truckId: string | null; truckLicensePlate: string }> {
    if (truckId === null || truckId === undefined || truckId === "") return { truckId: null, truckLicensePlate: "" };
    if (typeof truckId !== "string") throw new HttpsError("invalid-argument", "truckId must be a string or null");
    const snap = await db.collection(COL_TRUCKS).doc(truckId).get();
    if (!snap.exists) throw new HttpsError("not-found", `Truck ${truckId} not found`);
    return { truckId, truckLicensePlate: String(snap.get("licensePlate") ?? "") };
}

interface RegisterRequest {
    imei?: string;
    label?: string;
    truckId?: string | null;
}

export const registerGpsDevice = onCall<RegisterRequest>(
    { region: "asia-southeast1", enforceAppCheck: false },
    async (request) => {
        const caller = requireAdmin(request);
        const imei = requireImei(request.data?.imei);
        const db = admin.firestore();
        const truck = await resolveTruck(db, request.data?.truckId);
        const key = generateDeviceKey();
        const now = admin.firestore.FieldValue.serverTimestamp();

        const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
        await db.runTransaction(async (tx) => {
            if ((await tx.get(deviceRef)).exists) {
                throw new HttpsError("already-exists", `Device ${imei} is already registered`);
            }
            tx.create(deviceRef, {
                imei,
                label: cleanLabel(request.data?.label),
                ...truck,
                status: "active" satisfies DeviceStatus,
                createdAt: now,
                createdBy: caller.email || caller.uid,
                keyRotatedAt: now,
                lastSeenAt: null,
                fwVersion: null,
                lastStatus: null,
            });
            tx.set(db.collection(COL_GPS_DEVICE_KEYS).doc(imei), { keyHash: hashDeviceKey(key), updatedAt: now });
        });

        return { imei, key };
    },
);

export const rotateGpsDeviceKey = onCall<{ imei?: string }>(
    { region: "asia-southeast1", enforceAppCheck: false },
    async (request) => {
        requireAdmin(request);
        const imei = requireImei(request.data?.imei);
        const db = admin.firestore();
        const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
        const key = generateDeviceKey();
        const now = admin.firestore.FieldValue.serverTimestamp();

        await db.runTransaction(async (tx) => {
            if (!(await tx.get(deviceRef)).exists) throw new HttpsError("not-found", `Device ${imei} not found`);
            // Overwrite the hash: the old key stops working on the device's next request.
            tx.set(db.collection(COL_GPS_DEVICE_KEYS).doc(imei), { keyHash: hashDeviceKey(key), updatedAt: now });
            tx.update(deviceRef, { keyRotatedAt: now });
        });

        return { imei, key };
    },
);

interface UpdateRequest {
    imei?: string;
    label?: string;
    /** Omit = unchanged, null/"" = unbind. */
    truckId?: string | null;
    status?: DeviceStatus;
}

export const updateGpsDevice = onCall<UpdateRequest>(
    { region: "asia-southeast1", enforceAppCheck: false },
    async (request) => {
        requireAdmin(request);
        const data = request.data ?? {};
        const imei = requireImei(data.imei);
        const db = admin.firestore();
        const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
        const snap = await deviceRef.get();
        if (!snap.exists) throw new HttpsError("not-found", `Device ${imei} not found`);

        const patch: Record<string, unknown> = {};
        if (data.label !== undefined) patch.label = cleanLabel(data.label);
        if (data.status !== undefined) {
            if (data.status !== "active" && data.status !== "disabled") {
                throw new HttpsError("invalid-argument", "status must be active or disabled");
            }
            patch.status = data.status;
        }

        let truckChanged = false;
        if (data.truckId !== undefined) {
            const truck = await resolveTruck(db, data.truckId);
            truckChanged = truck.truckId !== (snap.get("truckId") ?? null);
            Object.assign(patch, truck);
        }

        if (Object.keys(patch).length === 0) return { imei, changed: false };
        await deviceRef.update(patch);

        // The live marker carries the old truck's plate — drop it; the next upload recreates it.
        // History in gps_tracks keeps the truck it was recorded on (truckId frozen at ingest).
        if (truckChanged) {
            await db.collection(COL_VEHICLE_LOCATIONS).doc(vehicleLocationDocId(imei)).delete();
        }
        return { imei, changed: true };
    },
);
