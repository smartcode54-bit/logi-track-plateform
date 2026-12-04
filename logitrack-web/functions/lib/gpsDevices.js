"use strict";
/**
 * GPS tracker device admin — ADR 0032, spec gps-tracker-telemetry-upload (R18, R19).
 *
 * The device key is generated here and returned ONCE; only sha256(key) is stored, in
 * `gps_device_keys/{imei}` which no client can read. Admin only. Same App Check stance as the other
 * admin callables the web calls (enforceAppCheck: false — auth + admin claim checked below).
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateGpsDevice = exports.rotateGpsDeviceKey = exports.registerGpsDevice = void 0;
const admin = __importStar(require("firebase-admin"));
const https_1 = require("firebase-functions/v2/https");
const gpsTrack_1 = require("./core/gpsTrack");
const COL_GPS_DEVICES = "gps_devices";
const COL_GPS_DEVICE_KEYS = "gps_device_keys";
const COL_TRUCKS = "trucks";
const COL_VEHICLE_LOCATIONS = "vehicle_locations";
const LABEL_MAX = 60;
function requireAdmin(request) {
    if (!request.auth)
        throw new https_1.HttpsError("unauthenticated", "Auth required");
    const token = request.auth.token;
    if (!(token.admin === true || token["role"] === "admin"))
        throw new https_1.HttpsError("permission-denied", "Admin only");
    return { uid: request.auth.uid, email: typeof token.email === "string" ? token.email : "" };
}
function requireImei(v) {
    const imei = typeof v === "string" ? v.trim() : "";
    if (!(0, gpsTrack_1.isValidImei)(imei))
        throw new https_1.HttpsError("invalid-argument", "IMEI must be 15 digits with a valid check digit");
    return imei;
}
function cleanLabel(v) {
    return typeof v === "string" ? v.trim().slice(0, LABEL_MAX) : "";
}
/** Resolve a truck id to its plate; null/"" = unbind. Unknown truck → error, never a silent unbind. */
async function resolveTruck(db, truckId) {
    if (truckId === null || truckId === undefined || truckId === "")
        return { truckId: null, truckLicensePlate: "" };
    if (typeof truckId !== "string")
        throw new https_1.HttpsError("invalid-argument", "truckId must be a string or null");
    const snap = await db.collection(COL_TRUCKS).doc(truckId).get();
    if (!snap.exists)
        throw new https_1.HttpsError("not-found", `Truck ${truckId} not found`);
    return { truckId, truckLicensePlate: String(snap.get("licensePlate") ?? "") };
}
exports.registerGpsDevice = (0, https_1.onCall)({ region: "asia-southeast1", enforceAppCheck: false }, async (request) => {
    const caller = requireAdmin(request);
    const imei = requireImei(request.data?.imei);
    const db = admin.firestore();
    const truck = await resolveTruck(db, request.data?.truckId);
    const key = (0, gpsTrack_1.generateDeviceKey)();
    const now = admin.firestore.FieldValue.serverTimestamp();
    const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
    await db.runTransaction(async (tx) => {
        if ((await tx.get(deviceRef)).exists) {
            throw new https_1.HttpsError("already-exists", `Device ${imei} is already registered`);
        }
        tx.create(deviceRef, {
            imei,
            label: cleanLabel(request.data?.label),
            ...truck,
            status: "active",
            createdAt: now,
            createdBy: caller.email || caller.uid,
            keyRotatedAt: now,
            lastSeenAt: null,
            fwVersion: null,
            lastStatus: null,
        });
        tx.set(db.collection(COL_GPS_DEVICE_KEYS).doc(imei), { keyHash: (0, gpsTrack_1.hashDeviceKey)(key), updatedAt: now });
    });
    return { imei, key };
});
exports.rotateGpsDeviceKey = (0, https_1.onCall)({ region: "asia-southeast1", enforceAppCheck: false }, async (request) => {
    requireAdmin(request);
    const imei = requireImei(request.data?.imei);
    const db = admin.firestore();
    const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
    const key = (0, gpsTrack_1.generateDeviceKey)();
    const now = admin.firestore.FieldValue.serverTimestamp();
    await db.runTransaction(async (tx) => {
        if (!(await tx.get(deviceRef)).exists)
            throw new https_1.HttpsError("not-found", `Device ${imei} not found`);
        // Overwrite the hash: the old key stops working on the device's next request.
        tx.set(db.collection(COL_GPS_DEVICE_KEYS).doc(imei), { keyHash: (0, gpsTrack_1.hashDeviceKey)(key), updatedAt: now });
        tx.update(deviceRef, { keyRotatedAt: now });
    });
    return { imei, key };
});
exports.updateGpsDevice = (0, https_1.onCall)({ region: "asia-southeast1", enforceAppCheck: false }, async (request) => {
    requireAdmin(request);
    const data = request.data ?? {};
    const imei = requireImei(data.imei);
    const db = admin.firestore();
    const deviceRef = db.collection(COL_GPS_DEVICES).doc(imei);
    const snap = await deviceRef.get();
    if (!snap.exists)
        throw new https_1.HttpsError("not-found", `Device ${imei} not found`);
    const patch = {};
    if (data.label !== undefined)
        patch.label = cleanLabel(data.label);
    if (data.status !== undefined) {
        if (data.status !== "active" && data.status !== "disabled") {
            throw new https_1.HttpsError("invalid-argument", "status must be active or disabled");
        }
        patch.status = data.status;
    }
    let truckChanged = false;
    if (data.truckId !== undefined) {
        const truck = await resolveTruck(db, data.truckId);
        truckChanged = truck.truckId !== (snap.get("truckId") ?? null);
        Object.assign(patch, truck);
    }
    if (Object.keys(patch).length === 0)
        return { imei, changed: false };
    await deviceRef.update(patch);
    // The live marker carries the old truck's plate — drop it; the next upload recreates it.
    // History in gps_tracks keeps the truck it was recorded on (truckId frozen at ingest).
    if (truckChanged) {
        await db.collection(COL_VEHICLE_LOCATIONS).doc((0, gpsTrack_1.vehicleLocationDocId)(imei)).delete();
    }
    return { imei, changed: true };
});
//# sourceMappingURL=gpsDevices.js.map