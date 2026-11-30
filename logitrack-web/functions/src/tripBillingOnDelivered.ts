import * as admin from "firebase-admin";
import { logger } from "firebase-functions";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import {
    computeTripBillingFromParts,
    computeMultiDeliveryBilling,
    diagnoseRoundPricingMismatch,
    extractHubId,
    getTripBillingDateMs,
    isFrozenBillingSnapshot,
    normalizeDestinationCode,
    normalizeVehicleClass,
    parseBandStepParams,
    parseFuelPricingModel,
    parsePriceBasis,
    timestampLikeToMillis,
    type BillingRateEntry,
    type BillingRoundProvenance,
    type RoundPricingMismatch,
    type FuelRateAdjustment,
    type TaskBillingInput,
    type TripBillingTimestamps,
    type DeliveryStopForBilling,
} from "./core/billingCompute";
import {
    loadBillingPeriodLocks,
    type BillingPeriodLocks,
    type LockedPeriod,
} from "./core/billingPeriodLock";
import {
    computeTripShimUrl,
    goPricesBilling,
    isMobileShimCall,
    logitrackApiBaseUrl,
    logitrackApiKey,
    postShim,
    shimBaseUrl,
} from "./core/goShim";

const COL_TASKS = "tasks";
const COL_RATE_ENTRIES = "customer_rate_entries";
const COL_FUEL_ADJ = "customer_fuel_rate_adjustments";
const COL_TRIP_RECORDS = "trip_records";
const COL_HUBS = "hubs";
const COL_SERVICE_FEES = "customer_service_fees";
const COL_CUSTOMERS = "customers";
const COL_SUBCONTRACTORS = "subcontractors";

/** Which date decides a customer's billing period + rate round (ADR 0027). */
type BillingDateBasis = "plan" | "delivered";

/** Per-customer billing inputs cached across a backfill run: rate rows + fuel rounds + date basis. */
type CustomerBillingCache = {
    rateEntries: BillingRateEntry[];
    fuelAdjustments: FuelRateAdjustment[];
    billingDateBasis: BillingDateBasis;
};

function basisFromSnap(snap: admin.firestore.DocumentSnapshot): BillingDateBasis {
    return snap.exists && snap.get("billingDateBasis") === "plan" ? "plan" : "delivered";
}

/**
 * Resolve a billing entity's date basis (ADR 0027/0028). The billing entity id may be a customer OR a
 * subcontractor/partner (a hub can link to either — `customerLinkKind`). Read `customers/{id}` first;
 * if that doc doesn't exist the id is a partner, so fall back to `subcontractors/{id}`. Missing = "delivered".
 * Pass `custSnap` when the caller already fetched the customer doc to avoid a second read.
 */
async function resolveBillingDateBasis(
    db: admin.firestore.Firestore,
    entityId: string,
    custSnap?: admin.firestore.DocumentSnapshot
): Promise<BillingDateBasis> {
    const cs = custSnap ?? (await db.collection(COL_CUSTOMERS).doc(entityId).get());
    if (cs.exists) return basisFromSnap(cs);
    const sub = await db.collection(COL_SUBCONTRACTORS).doc(entityId).get();
    return basisFromSnap(sub);
}

/**
 * The instant a trip bills against (ADR 0027). For a plan-basis customer it is the task's plan date
 * (`tasks.date`); otherwise 0 = "no override", so callers fall back to the delivery instant
 * (ADR 0008 §3). Returned in epoch ms.
 */
function resolvePlanBillingDateMs(basis: BillingDateBasis, task: Record<string, unknown>): number {
    if (basis !== "plan") return 0;
    const planMs = timestampLikeToMillis(task.date);
    return planMs > 0 ? planMs : 0;
}

/**
 * Stamp `billingDate` + `billingCustomerId` on a delivered trip whose price could not be computed
 * (ADR 0027 / 0008 §6). Without this, a plan-basis trip that fails rate lookup would carry no
 * billingDate and vanish from its planned-month Billing Document entirely — the exact "หลุดวางบิล"
 * leak this feature exists to close. Best-effort: a failed stamp must not mask the original error.
 */
async function stampBillingDateOnUnpriced(
    tripRef: admin.firestore.DocumentReference,
    billingDateTs: admin.firestore.Timestamp | null,
    customerId: string,
    tripId: string
): Promise<void> {
    if (!billingDateTs) return;
    try {
        await tripRef.update({
            billingDate: billingDateTs,
            billingCustomerId: customerId,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
    } catch (e) {
        logger.warn("[billingSnapshot] failed to stamp billingDate on unpriced trip", {
            tripId,
            error: String(e),
        });
    }
}

function normalizeStoredCode(v: string | null | undefined): string {
    return (v ?? "").trim().toUpperCase();
}

/**
 * Hub lookup maps. Kept as TWO separate maps on purpose:
 *  - nameToCode: display name ("ประเวศ18") → source_id ("SPK890146")
 *  - codeToName: source_id ("SPK890174") → display name ("ห้วยขวาง10")
 *
 * They MUST NOT be merged into one map: a merged map makes resolveDestination
 * ambiguous — a destination already stored as a code ("SPK890174") would match
 * the reverse (code→name) entry and get wrongly translated to a Thai display
 * name, which then fails to match rate cards keyed by code. (This was the
 * "No rate: SPK-GW → ห้วยขวาง10" bug.)
 */
interface HubMaps {
    nameToCode: Map<string, string>;
    codeToName: Map<string, string>;
}

async function buildHubMaps(db: admin.firestore.Firestore): Promise<HubMaps> {
    const snap = await db.collection(COL_HUBS).get();
    const nameToCode = new Map<string, string>();
    const codeToName = new Map<string, string>();
    snap.docs.forEach((d) => {
        const data = d.data();
        const code = String(data.source_id ?? data.hubId ?? "").trim();
        if (!code) return;
        for (const nameField of [data.source_name_th, data.source_name_en, data.hubName]) {
            const name = typeof nameField === "string" ? nameField.trim() : "";
            // Skip names equal to the code so a code never maps to itself in nameToCode.
            if (name && name !== code && !nameToCode.has(name)) nameToCode.set(name, code);
        }
        const displayName = typeof data.source_name_th === "string" ? data.source_name_th.trim() : "";
        if (displayName && !codeToName.has(code)) codeToName.set(code, displayName);
    });
    return { nameToCode, codeToName };
}

/** Translate a display name → code. Codes (and unknown values) pass through unchanged. */
function resolveNameToCode(raw: string | undefined, nameToCode?: Map<string, string>): string | undefined {
    if (!raw || !nameToCode) return raw;
    return nameToCode.get(raw.trim()) ?? raw;
}

function mapRateDoc(customerId: string, doc: admin.firestore.QueryDocumentSnapshot): BillingRateEntry {
    const d = doc.data();
    return {
        id: doc.id,
        customerId,
        importId: String(d.importId ?? ""),
        hubId: normalizeStoredCode(String(d.hubId ?? "")),
        destinationCode: normalizeDestinationCode(String(d.destinationCode ?? "")),
        vehicleClass: normalizeStoredCode(String(d.vehicleClass ?? "4WJ")),
        rateThb: Number(d.rateThb ?? 0),
        effectiveFromMs: timestampLikeToMillis(d.effectiveFrom),
        jobCategory: d.jobCategory === "SUPPLEMENTARY" ? "SUPPLEMENTARY" : "PRIMARY",
        voided: d.voided === true,
        // ADR 0029 — a base price is only ever combined with a band-step round (guard in billingCompute).
        priceBasis: parsePriceBasis(d.priceBasis),
        // ADR 0009 §9 — a same-day re-import supersedes the earlier row.
        recordedAtMs: timestampLikeToMillis(d.importedAt ?? d.createdAt),
    };
}

function mapFuelDoc(customerId: string, doc: admin.firestore.QueryDocumentSnapshot): FuelRateAdjustment {
    const d = doc.data();
    return {
        id: doc.id,
        customerId,
        effectiveFromMs: timestampLikeToMillis(d.effectiveFrom),
        rateMultiplier: Number(d.rateMultiplier ?? 1),
        addThbPerTrip: Number(d.addThbPerTrip ?? 0),
        // The band printed on an invoice is derived from this price and denormalized onto the
        // trip, so it can never be contradicted by a later edit of the announcement (ADR 0009 §4).
        referenceFuelPriceThb:
            d.referenceFuelPriceThbPerLitre != null ? Number(d.referenceFuelPriceThbPerLitre) : undefined,
        voided: d.voided === true,
        // ADR 0029 — band-step round: the step and contract terms frozen on the announcement.
        pricingModel: parseFuelPricingModel(d.pricingModel),
        bandStep: Number.isInteger(d.bandStep) ? Number(d.bandStep) : undefined,
        bandStepParams: parseBandStepParams(d.bandStepParams) ?? undefined,
        // ADR 0009 §9 — a round announced again for the same day supersedes the earlier one.
        recordedAtMs: timestampLikeToMillis(d.createdAt),
    };
}

/**
 * Round provenance written beside every computed price (ADR 0009 §4 + ADR 0029). One helper so the
 * single, multi-drop and หลัก/เสริม-edit paths can never drift apart again. Nulls clear stale values
 * when a trip is re-priced under a different kind of round.
 */
function roundProvenanceFields(c: BillingRoundProvenance): Record<string, unknown> {
    return {
        billingRoundEffectiveFromDateStr: c.roundEffectiveFromDateStr,
        billingFuelBandLowerThb: c.fuelBandLowerThb ?? null,
        billingFuelBandUpperThb: c.fuelBandUpperThb ?? null,
        billingReferenceFuelPriceThb: c.referenceFuelPriceThb ?? null,
        billingFuelPricingModel: c.fuelPricingModel ?? null,
        billingFuelBandStep: c.fuelBandStep ?? null,
        billingFuelStepBasisPoints: c.fuelStepBasisPoints ?? null,
    };
}

/**
 * The error for a route that HAS a rate row but cannot be priced because the row and the round do
 * not belong together (ADR 0029) — says what to fix instead of a bare "No rate".
 */
function roundMismatchMessage(
    reason: RoundPricingMismatch,
    hubId: string,
    destination: string,
    vehicleClass: string
): string {
    const route = `${hubId} → ${destination} (${vehicleClass})`;
    switch (reason) {
        case "final_rate_with_band_step_round":
            return `Rate card ยังเป็นราคาสุดท้าย — นำเข้าราคาฐานของ ${route} ก่อน (รอบน้ำมันเป็นแบบขั้นน้ำมัน)`;
        case "base_rate_with_legacy_round":
            return `Rate card ราคาฐานของ ${route} ต้องใช้รอบน้ำมันแบบขั้นน้ำมัน — ยังไม่มีรอบขั้นน้ำมันที่มีผลในวันนี้`;
        case "invalid_band_step_round":
            return `รอบน้ำมันแบบขั้นน้ำมันไม่มีขั้น/เงื่อนไข — ยกเลิกรอบแล้วประกาศใหม่ (${route})`;
    }
}

interface ComputeBillingResponse {
    ok: boolean;
    skipped?: boolean;
    billingEstimateThb?: number;
    error?: string;
    /** Set when nothing was written because a sent/paid invoice covers the period (ADR 0008 §5). */
    blockedInvoiceNumber?: string;
    /** A frozen trip kept its price but its `billingDate` moved to the plan date (ADR 0027 §9). */
    billingDateMoved?: boolean;
}

/**
 * ADR 0008 §5 — a priced row is not rewritten when its current OR its new period already carries a
 * sent/paid invoice, so a forced recompute can neither change an issued period's amount nor move a
 * row out of / into one. The current period is read on `billingDate` (the axis the invoice was built
 * on; for a delivered-basis customer it equals the delivery instant), falling back to the delivery
 * instant for rows priced before `billingDate` existed. `locks` is only passed by forced callers, so
 * the first pricing of a just-delivered trip is never blocked.
 */
function periodLockBlocking(
    locks: BillingPeriodLocks | undefined,
    data: Record<string, unknown>,
    newCustomerId: string,
    newBillingMs: number
): LockedPeriod | null {
    if (!locks || typeof data.billingEstimateThb !== "number") return null;
    const oldCustomerId = typeof data.billingCustomerId === "string" ? data.billingCustomerId : "";
    const oldMs = timestampLikeToMillis(data.billingDate) || timestampLikeToMillis(data.deliveredTimestamp);
    return locks.lockFor(oldCustomerId, oldMs) ?? locks.lockFor(newCustomerId, newBillingMs);
}

function blockedResponse(lock: LockedPeriod): ComputeBillingResponse {
    return {
        ok: false,
        blockedInvoiceNumber: lock.invoiceNumber,
        error: `Period already invoiced (${lock.invoiceNumber}) — cancel or credit-note it first`,
    };
}

/**
 * A frozen trip's PRICE never moves (ADR-0005), but its billing AXIS must still follow the plan date
 * for a plan-basis customer (ADR 0027 §9). Without this a เสริม trip priced before its customer opted
 * into plan-date billing — or whose plan date was edited afterwards — stays in the delivery month
 * forever, because the forced recompute that would re-stamp it returned before touching `billingDate`.
 * Re-stamps `billingDate` only; every price field is left exactly as it is. Anything missing
 * (customer, task) leaves the trip untouched and reports the usual frozen skip.
 */
async function restampFrozenBillingDate(
    db: admin.firestore.Firestore,
    tripId: string,
    data: Record<string, unknown>,
    tripRef: admin.firestore.DocumentReference,
    locks?: BillingPeriodLocks,
    rateCache?: Map<string, CustomerBillingCache>,
    taskCache?: Map<string, Record<string, unknown>>
): Promise<ComputeBillingResponse> {
    const price = data.billingEstimateThb as number;
    const frozenSkip: ComputeBillingResponse = { ok: true, skipped: true, billingEstimateThb: price };
    const customerId = typeof data.billingCustomerId === "string" ? data.billingCustomerId.trim() : "";
    const taskId = typeof data.taskId === "string" ? data.taskId.trim() : "";
    if (!customerId || !taskId) return frozenSkip;
    try {
        const basis =
            rateCache?.get(customerId)?.billingDateBasis ?? (await resolveBillingDateBasis(db, customerId));
        let task = taskCache?.get(taskId);
        if (!task) {
            const taskSnap = await db.collection(COL_TASKS).doc(taskId).get();
            if (!taskSnap.exists) return frozenSkip;
            task = taskSnap.data() as Record<string, unknown>;
        }
        const planMs = resolvePlanBillingDateMs(basis, task);
        const targetMs = planMs > 0 ? planMs : timestampLikeToMillis(data.deliveredTimestamp);
        if (!targetMs || targetMs === timestampLikeToMillis(data.billingDate)) return frozenSkip;

        const lock = periodLockBlocking(locks, data, customerId, targetMs);
        if (lock) return blockedResponse(lock);

        await tripRef.update({
            billingDate: admin.firestore.Timestamp.fromMillis(targetMs),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return { ...frozenSkip, billingDateMoved: true };
    } catch (e) {
        logger.warn("[billingSnapshot] failed to re-stamp billingDate on frozen trip", {
            tripId,
            error: String(e),
        });
        return frozenSkip;
    }
}

/** Shared core: persist billing snapshot from already-read trip fields (idempotent). */
async function tryWriteBillingSnapshotFromTripData(
    db: admin.firestore.Firestore,
    tripId: string,
    data: Record<string, unknown>,
    tripRef: admin.firestore.DocumentReference,
    hubMaps?: HubMaps,
    forceRecompute?: boolean,
    rateCache?: Map<string, CustomerBillingCache>,
    taskCache?: Map<string, Record<string, unknown>>,
    locks?: BillingPeriodLocks
): Promise<ComputeBillingResponse> {
    if (data.status !== "delivered") {
        return { ok: true, skipped: true, error: "Trip is not delivered yet" };
    }

    if (!forceRecompute && typeof data.billingEstimateThb === "number") {
        return { ok: true, skipped: true, billingEstimateThb: data.billingEstimateThb as number };
    }

    // Frozen pricing (ADR-0005): a supplementary trip — or any manually-overridden snapshot —
    // keeps its agreed price. Even a forced recompute must NOT overwrite it once it has one; it may
    // only move to the period its plan date says (ADR 0027 §9). A เสริม label carrying fuel is NOT
    // frozen — see isFrozenBillingSnapshot — so a corrupted เสริม price can be repaired.
    if (forceRecompute && typeof data.billingEstimateThb === "number" && isFrozenBillingSnapshot(data)) {
        return restampFrozenBillingDate(db, tripId, data, tripRef, locks, rateCache, taskCache);
    }

    const taskId = typeof data.taskId === "string" ? data.taskId.trim() : "";
    if (!taskId) {
        logger.warn("[billingSnapshot] delivered trip missing taskId", { tripId });
        return { ok: false, error: "Trip missing taskId" };
    }

    let t: Record<string, unknown> | undefined = taskCache?.get(taskId);
    if (!t) {
        let taskSnap: admin.firestore.DocumentSnapshot;
        try {
            taskSnap = await db.collection(COL_TASKS).doc(taskId).get();
        } catch (e) {
            logger.error("[billingSnapshot] task load failed", e);
            return { ok: false, error: "Failed to load task" };
        }
        if (!taskSnap.exists) {
            logger.warn("[billingSnapshot] task not found", { taskId, tripId });
            return { ok: false, error: "Task not found" };
        }
        t = taskSnap.data() as Record<string, unknown>;
    }
    const rawDestination = typeof t.destination === "string" ? t.destination : undefined;
    const rawSourceHub = typeof t.sourceHub === "string" ? t.sourceHub : undefined;
    const nameToCode = hubMaps?.nameToCode;
    const codeToName = hubMaps?.codeToName;
    // Resolve to CODE form only: display name → source_id ("J&T EXPRESS บางปู" → "SPK-GW",
    // "ประเวศ18" → "SPK890146"). Values already stored as a code ("SPK890174", "SPK-GW")
    // pass through unchanged so they match rate cards keyed by code.
    const resolvedSourceHub = resolveNameToCode(rawSourceHub, nameToCode);
    const resolvedDestination = resolveNameToCode(rawDestination, nameToCode);
    const taskInput: TaskBillingInput = {
        sourceHub: resolvedSourceHub,
        destination: resolvedDestination,
        truckType: typeof t.truckType === "string" ? t.truckType : undefined,
        // Explicit billing customer chosen at assign time wins over the hub-derived link (ADR 0027).
        billingCustomerId: typeof t.billingCustomerId === "string" ? t.billingCustomerId : undefined,
        sourceHubLinkedCustomerId:
            typeof t.sourceHubLinkedCustomerId === "string" ? t.sourceHubLinkedCustomerId : undefined,
        destinationLinkedCustomerId:
            typeof t.destinationLinkedCustomerId === "string" ? t.destinationLinkedCustomerId : undefined,
    };

    const customerId =
        taskInput.billingCustomerId?.trim() ||
        taskInput.sourceHubLinkedCustomerId?.trim() ||
        taskInput.destinationLinkedCustomerId?.trim() ||
        "";
    if (!customerId) {
        logger.warn("[billingSnapshot] task has no linked customer", { taskId, tripId });
        return { ok: false, error: "Task has no linked customer" };
    }

    // หลัก/เสริม (ADR-0006, supersedes ADR-0005 decision #3): admins may now pick it explicitly
    // on the task at assign time. When present, it's authoritative — the PRIMARY probe is
    // skipped and billing goes straight to the chosen category's rate card. A legacy task with
    // no explicit value (created before this change) keeps the original derivation: try PRIMARY,
    // fall back to SUPPLEMENTARY. Either way the resolved category is frozen when SUPPLEMENTARY.
    const explicitJobCategory: "PRIMARY" | "SUPPLEMENTARY" | undefined =
        t.jobCategory === "SUPPLEMENTARY" ? "SUPPLEMENTARY" : t.jobCategory === "PRIMARY" ? "PRIMARY" : undefined;
    const overrideFor = (cat: "PRIMARY" | "SUPPLEMENTARY") =>
        cat === "SUPPLEMENTARY" ? { billingManualOverride: true } : {};

    let rateEntries: BillingRateEntry[];
    let fuelAdjustments: FuelRateAdjustment[];
    let billingDateBasis: BillingDateBasis;
    if (rateCache?.has(customerId)) {
        ({ rateEntries, fuelAdjustments, billingDateBasis } = rateCache.get(customerId)!);
    } else {
        const [rateSnap, fuelSnap, custSnap] = await Promise.all([
            db.collection(COL_RATE_ENTRIES).where("customerId", "==", customerId).get(),
            db.collection(COL_FUEL_ADJ).where("customerId", "==", customerId).get(),
            db.collection(COL_CUSTOMERS).doc(customerId).get(),
        ]);
        rateEntries = rateSnap.docs.map((d) => mapRateDoc(customerId, d));
        fuelAdjustments = fuelSnap.docs.map((d) => mapFuelDoc(customerId, d));
        billingDateBasis = await resolveBillingDateBasis(db, customerId, custSnap);
        rateCache?.set(customerId, { rateEntries, fuelAdjustments, billingDateBasis });
    }

    // Plan-date billing (ADR 0027): a plan-basis customer bills against the task's plan date
    // (tasks.date, Bangkok calendar day) rather than the delivery instant (ADR 0008 §3). Stored on
    // the trip as `billingDate` so the Billing Document / Income group and the recompute scan by it.
    const planBillingMs = resolvePlanBillingDateMs(billingDateBasis, t);
    const billingDateMs = planBillingMs > 0 ? planBillingMs : timestampLikeToMillis(data.deliveredTimestamp);
    const billingDateTs: admin.firestore.Timestamp | null =
        billingDateMs > 0 ? admin.firestore.Timestamp.fromMillis(billingDateMs) : null;

    const tripParts: TripBillingTimestamps = {
        deliveredTimestamp: data.deliveredTimestamp,
        createdAt: data.createdAt,
        // Only override for plan basis; delivered basis stays exactly on deliveredTimestamp.
        billingDateMs: planBillingMs > 0 ? planBillingMs : undefined,
    };

    // Check if this is a multi-delivery trip
    const isMultiDelivery = data.isMultiDelivery === true;
    const deliveryStopsProgress = Array.isArray(data.deliveryStopsProgress) ? data.deliveryStopsProgress : [];

    if (isMultiDelivery && deliveryStopsProgress.length >= 2) {
        // Multi-delivery billing: stop[0] = base rate (planned destination), stop[1+] = extra stops charged
        const stops: DeliveryStopForBilling[] = deliveryStopsProgress
            .filter((stop: any) => stop.destination && stop.status === "delivered")
            .map((stop: any) => ({
                index: typeof stop.index === "number" ? stop.index : 1,
                destination: String(stop.destination ?? ""),
            }));

        if (stops.length < 2) {
            logger.warn("[billingSnapshot] multi-delivery trip has < 2 delivered stops", {
                tripId,
                taskId,
                delivered: stops.length,
            });
            return { ok: false, error: "Multi-delivery trip has < 2 delivered stops" };
        }

        // Flat extra-stop service fee (customer_service_fees, feeType "extra_stop").
        // When set, every extra stop (stop 2+) is charged this fixed amount instead of a
        // per-route rate-card lookup.
        let extraStopFeeThb: number | undefined;
        try {
            const feeSnap = await db
                .collection(COL_SERVICE_FEES)
                .where("customerId", "==", customerId)
                .get();
            const extraStopDoc = feeSnap.docs.find((d) => d.data().feeType === "extra_stop");
            if (extraStopDoc) {
                const amt = Number(extraStopDoc.data().amountThb ?? 0);
                if (Number.isFinite(amt) && amt >= 0) extraStopFeeThb = amt;
            }
        } catch (e) {
            logger.warn("[billingSnapshot] failed to load extra_stop service fee", { customerId, error: String(e) });
        }

        // Category: honor an explicit task-level choice (ADR-0006) — skip the PRIMARY probe
        // entirely when the task is explicitly marked เสริม. Otherwise (explicit หลัก, or a
        // legacy task with no explicit value) derive as before: try PRIMARY, fall back to
        // SUPPLEMENTARY (ADR-0005).
        const mVehicleClass = normalizeVehicleClass(taskInput.truckType || "4WJ");
        let multiComputed: ReturnType<typeof computeMultiDeliveryBilling>;
        let resolvedCategory: "PRIMARY" | "SUPPLEMENTARY" = "PRIMARY";
        if (explicitJobCategory === "SUPPLEMENTARY") {
            multiComputed = computeMultiDeliveryBilling(
                tripParts, taskInput, stops, mVehicleClass, rateEntries, fuelAdjustments, extraStopFeeThb, "SUPPLEMENTARY"
            );
            resolvedCategory = "SUPPLEMENTARY";
        } else if (explicitJobCategory === "PRIMARY") {
            // Explicit หลัก (ADR-0006): PRIMARY rate rule only, no fallback to เสริม.
            multiComputed = computeMultiDeliveryBilling(
                tripParts, taskInput, stops, mVehicleClass, rateEntries, fuelAdjustments, extraStopFeeThb, "PRIMARY"
            );
            resolvedCategory = "PRIMARY";
        } else {
            // Legacy task with no explicit jobCategory: try PRIMARY, fall back to SUPPLEMENTARY.
            multiComputed = computeMultiDeliveryBilling(
                tripParts, taskInput, stops, mVehicleClass, rateEntries, fuelAdjustments, extraStopFeeThb, "PRIMARY"
            );
            if (!multiComputed) {
                multiComputed = computeMultiDeliveryBilling(
                    tripParts, taskInput, stops, mVehicleClass, rateEntries, fuelAdjustments, extraStopFeeThb, "SUPPLEMENTARY"
                );
                if (multiComputed) resolvedCategory = "SUPPLEMENTARY";
            }
        }

        if (!multiComputed) {
            logger.warn("[billingSnapshot] could not compute multi-delivery billing", {
                tripId,
                taskId,
                customerId,
                stops: stops.length,
            });
            if (!periodLockBlocking(locks, data, customerId, billingDateMs)) {
                await stampBillingDateOnUnpriced(tripRef, billingDateTs, customerId, tripId);
            }
            const multiMismatch = diagnoseRoundPricingMismatch(
                tripParts, taskInput, rateEntries, fuelAdjustments, explicitJobCategory ?? "PRIMARY"
            );
            if (multiMismatch) {
                return {
                    ok: false,
                    error: roundMismatchMessage(
                        multiMismatch,
                        extractHubId(taskInput.sourceHub),
                        normalizeDestinationCode(taskInput.destination),
                        mVehicleClass
                    ),
                };
            }
            return { ok: false, error: "Could not compute multi-delivery billing" };
        }

        const multiLock = periodLockBlocking(locks, data, multiComputed.customerId, billingDateMs);
        if (multiLock) return blockedResponse(multiLock);

        await tripRef.update({
            billingEstimateThb: multiComputed.totalBillingThb,
            billingBaseRateThb: multiComputed.baseRateThb,
            billingStopChargeThb: multiComputed.stopChargeThb,
            billingIsMultiDelivery: true,
            billingLookupHubId: extractHubId(taskInput.sourceHub),
            billingLookupDestination: multiComputed.stopBreakdown[0]?.destination ?? null,
            billingMultiDeliveryBreakdown: multiComputed.stopBreakdown.map((stop) => ({
                stopIndex: stop.stopIndex,
                destination: stop.destination,
                baseRateThb: stop.baseRateThb,
                finalRateThb: stop.finalRateThb,
            })),
            billingFuelAdjustmentId: multiComputed.fuelAdjustmentId ?? null,
            billingRateMultiplier: multiComputed.rateMultiplier,
            billingCustomerId: multiComputed.customerId,
            // Parity with the single-delivery branch (ADR 0009 §4): this path used to write none
            // of the following, so multidrop rows had no round to print on an invoice.
            billingAddThbPerTrip: multiComputed.addThbPerTrip,
            billingRateImportId: multiComputed.rateImportId,
            billingEffectiveFromDateStr: multiComputed.effectiveFromDateStr ?? null,
            ...roundProvenanceFields(multiComputed),
            // Plan-date axis (ADR 0027): queryable field the Billing Document / Income group by.
            billingDate: billingDateTs,
            jobCategory: resolvedCategory,
            ...overrideFor(resolvedCategory),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        return { ok: true, billingEstimateThb: multiComputed.totalBillingThb };
    } else {
        // Single-delivery billing. Category: honor an explicit task-level choice (ADR-0006) —
        // skip the PRIMARY probe entirely when the task is explicitly marked เสริม. Otherwise
        // (explicit หลัก, or a legacy task with no explicit value) derive as before: try PRIMARY,
        // fall back to SUPPLEMENTARY (ADR-0005).
        let resolvedCategory: "PRIMARY" | "SUPPLEMENTARY" = "PRIMARY";
        const computeForCategory = (cat: "PRIMARY" | "SUPPLEMENTARY") => {
            let c = computeTripBillingFromParts(tripParts, taskInput, rateEntries, fuelAdjustments, cat);
            // Fallback for customers whose rate cards key destination by DISPLAY NAME instead of
            // code: if no rate matched the code form, retry once with the Thai display name.
            if (!c && codeToName && rawDestination) {
                const altDest = codeToName.get((resolvedDestination ?? rawDestination).trim())
                    ?? codeToName.get(rawDestination.trim());
                if (altDest && altDest !== resolvedDestination) {
                    c = computeTripBillingFromParts(
                        tripParts, { ...taskInput, destination: altDest }, rateEntries, fuelAdjustments, cat
                    );
                }
            }
            return c;
        };
        let computed: ReturnType<typeof computeForCategory>;
        if (explicitJobCategory === "SUPPLEMENTARY") {
            computed = computeForCategory("SUPPLEMENTARY");
            resolvedCategory = "SUPPLEMENTARY";
        } else if (explicitJobCategory === "PRIMARY") {
            // Explicit หลัก (ADR-0006): PRIMARY rate rule only. No fallback to เสริม —
            // a missing PRIMARY rate must fail loud, not silently bill (and freeze) at a
            // supplementary price.
            computed = computeForCategory("PRIMARY");
            resolvedCategory = "PRIMARY";
        } else {
            // Legacy task with no explicit jobCategory: derive as before (ADR-0005) —
            // try PRIMARY, fall back to SUPPLEMENTARY.
            computed = computeForCategory("PRIMARY");
            if (!computed) {
                computed = computeForCategory("SUPPLEMENTARY");
                if (computed) resolvedCategory = "SUPPLEMENTARY";
            }
        }
        if (!computed) {
            const hubId = extractHubId(taskInput.sourceHub);
            const destination = normalizeDestinationCode(taskInput.destination);
            const vehicleClass = normalizeStoredCode(taskInput.truckType || "4WJ");
            const billDateMs = getTripBillingDateMs(tripParts);
            logger.warn("[billingSnapshot] could not compute billing (no matching rate row)", {
                tripId,
                taskId,
                customerId,
                hubId,
                destination,
                vehicleClass,
                billDateMs,
                rateRowsForCustomer: rateEntries.length,
                rawTaskSourceHub: taskInput.sourceHub,
                rawTaskDestination: taskInput.destination,
            });
            if (!periodLockBlocking(locks, data, customerId, billingDateMs)) {
                await stampBillingDateOnUnpriced(tripRef, billingDateTs, customerId, tripId);
            }
            const mismatch = diagnoseRoundPricingMismatch(
                tripParts, taskInput, rateEntries, fuelAdjustments, explicitJobCategory ?? "PRIMARY"
            );
            if (mismatch) {
                return { ok: false, error: roundMismatchMessage(mismatch, hubId, destination, vehicleClass) };
            }
            return { ok: false, error: `No rate: ${hubId} → ${destination} (${vehicleClass})` };
        }

        const singleLock = periodLockBlocking(locks, data, computed.customerId, billingDateMs);
        if (singleLock) return blockedResponse(singleLock);

        await tripRef.update({
            billingEstimateThb: computed.finalRateThb,
            billingBaseRateThb: computed.baseRateThb,
            billingRateImportId: computed.rateImportId,
            billingLookupHubId: computed.lookupHubId,
            billingLookupDestination: computed.lookupDestination,
            billingFuelAdjustmentId: computed.fuelAdjustmentId ?? null,
            billingRateMultiplier: computed.rateMultiplier,
            billingAddThbPerTrip: computed.addThbPerTrip,
            billingEffectiveFromDateStr: computed.effectiveFromDateStr ?? null,
            ...roundProvenanceFields(computed),
            billingCustomerId: computed.customerId,
            // Plan-date axis (ADR 0027): queryable field the Billing Document / Income group by.
            billingDate: billingDateTs,
            jobCategory: resolvedCategory,
            ...overrideFor(resolvedCategory),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        return { ok: true, billingEstimateThb: computed.finalRateThb };
    }
}

interface ComputeBillingRequest {
    tripId: string;
    /**
     * Re-price a trip that already has a snapshot (ADR 0002 — an explicit admin action is the one
     * sanctioned way to move a settled price). Used after an admin edits the plan date / customer so
     * the trip re-derives under the correct plan-date round (ADR 0027). Admin only. The frozen-price
     * guard (SUPPLEMENTARY / manual override) still applies, and a period that already carries a
     * sent/paid invoice is never rewritten (ADR 0008 §5).
     */
    forceRecompute?: boolean;
}

/**
 * HTTPS Callable: compute and persist billing snapshot for a delivered trip.
 *
 * Call from mobile after marking trip as `delivered`, or from web admin backfill.
 * Idempotent: if `billingEstimateThb` already exists, returns `skipped: true`.
 */
export const computeTripBillingSnapshot = onCall<ComputeBillingRequest, Promise<ComputeBillingResponse>>(
    {
        region: "asia-southeast1",
        enforceAppCheck: false, // Web admin calls without App Check token; auth protected by request.auth check below
        secrets: [logitrackApiKey],
    },
    async (request): Promise<ComputeBillingResponse> => {
        if (!request.auth) {
            throw new HttpsError("unauthenticated", "Must be authenticated");
        }
        const tripId = request.data?.tripId?.trim();
        if (!tripId) {
            throw new HttpsError("invalid-argument", "tripId is required");
        }
        // A plain call only prices an UNPRICED trip (mobile, at delivery). Overwriting a settled
        // price is an admin action (ADR 0002) — a driver session must not be able to reprice.
        const forceRecompute = request.data?.forceRecompute === true;
        if (forceRecompute && request.auth.token.admin !== true) {
            throw new HttpsError("permission-denied", "Admin only: forceRecompute");
        }

        // mv-go shim (T38, R45): a driver's call goes to the Go API with the caller's own Firebase ID token and the
        // cf_shim key; the answer keeps {ok, skipped?, error?} (never an amount: the APK ignores it, Go prices on the
        // mirrored trip.delivered and its safety net anyway). Admin calls stay on this legacy path until the billing web
        // flag moves the pages to Go.
        if (goPricesBilling() && isMobileShimCall(request.auth.token as Record<string, unknown>, forceRecompute)) {
            const base = shimBaseUrl(logitrackApiBaseUrl.value());
            const bearer = String(request.rawRequest?.headers?.authorization ?? "");
            const out = await postShim(computeTripShimUrl(base, tripId), logitrackApiKey.value(), bearer, {});
            logger.info("[shim] computeTripBillingSnapshot", { tripId, ok: out.ok, skipped: out.skipped, error: out.error });
            return out;
        }

        const db = admin.firestore();
        const [tripSnap, hubMaps, locks] = await Promise.all([
            db.collection(COL_TRIP_RECORDS).doc(tripId).get(),
            buildHubMaps(db),
            // Only a forced call can overwrite a price, so only it needs the ADR 0008 §5 locks.
            forceRecompute ? loadBillingPeriodLocks(db) : Promise.resolve(undefined),
        ]);
        if (!tripSnap.exists) {
            throw new HttpsError("not-found", "Trip not found");
        }

        const data = tripSnap.data() as Record<string, unknown>;
        return tryWriteBillingSnapshotFromTripData(
            db, tripId, data, tripSnap.ref, hubMaps, forceRecompute, undefined, undefined, locks
        );
    }
);

interface SetTripJobCategoryRequest {
    tripId: string;
    jobCategory: "PRIMARY" | "SUPPLEMENTARY";
}

/**
 * HTTPS Callable (admin only): change a delivered trip's หลัก/เสริม (jobCategory) and re-derive its
 * price from the target category's rate card — the sanctioned manual escape hatch of ADR-0005/0006
 * (see shared-docs/adr/0002-edit-job-category-on-delivered-trip.md).
 *
 * Atomic: computes the new price FIRST for the explicit target category (no PRIMARY↔SUPPLEMENTARY
 * fallback). If no rate matches, throws and writes NOTHING — the trip keeps its old category + price.
 * On success writes `tasks.jobCategory` (source of truth, ADR-0006) AND the trip billing snapshot in
 * one batch, setting `billingManualOverride` true for SUPPLEMENTARY (re-freeze) and false for PRIMARY
 * (explicitly un-freeze so a future recompute is allowed). This is the ONLY path that moves a frozen
 * price; the guards in computeTripBillingSnapshot / backfill are left untouched.
 */
export const setTripJobCategory = onCall<SetTripJobCategoryRequest, Promise<ComputeBillingResponse>>(
    {
        region: "asia-southeast1",
        enforceAppCheck: false, // Web admin calls without App Check token; auth + admin checked below
    },
    async (request): Promise<ComputeBillingResponse> => {
        if (!request.auth) {
            throw new HttpsError("unauthenticated", "Must be authenticated");
        }
        const isAdmin =
            request.auth.token.admin === true || request.auth.token["role"] === "admin";
        if (!isAdmin) {
            throw new HttpsError("permission-denied", "Admin only");
        }
        const tripId = request.data?.tripId?.trim();
        if (!tripId) {
            throw new HttpsError("invalid-argument", "tripId is required");
        }
        const targetCategory: "PRIMARY" | "SUPPLEMENTARY" =
            request.data?.jobCategory === "SUPPLEMENTARY" ? "SUPPLEMENTARY" : "PRIMARY";

        const db = admin.firestore();
        const tripRef = db.collection(COL_TRIP_RECORDS).doc(tripId);
        const [tripSnap, hubMaps] = await Promise.all([tripRef.get(), buildHubMaps(db)]);
        if (!tripSnap.exists) {
            throw new HttpsError("not-found", "Trip not found");
        }
        const data = tripSnap.data() as Record<string, unknown>;
        if (data.status !== "delivered") {
            throw new HttpsError("failed-precondition", "Trip is not delivered yet");
        }

        const taskId = typeof data.taskId === "string" ? data.taskId.trim() : "";
        if (!taskId) {
            throw new HttpsError("failed-precondition", "Trip missing taskId");
        }
        const taskRef = db.collection(COL_TASKS).doc(taskId);
        const taskSnap = await taskRef.get();
        if (!taskSnap.exists) {
            throw new HttpsError("not-found", "Task not found");
        }
        const t = taskSnap.data() as Record<string, unknown>;

        // No-op when the task and trip already carry the target category (nothing to recompute).
        const currentTaskCategory =
            t.jobCategory === "SUPPLEMENTARY" ? "SUPPLEMENTARY" : t.jobCategory === "PRIMARY" ? "PRIMARY" : undefined;
        if (currentTaskCategory === targetCategory && data.jobCategory === targetCategory) {
            return {
                ok: true,
                skipped: true,
                billingEstimateThb:
                    typeof data.billingEstimateThb === "number" ? (data.billingEstimateThb as number) : undefined,
            };
        }

        // Resolve billing inputs — identical resolution to tryWriteBillingSnapshotFromTripData.
        const rawDestination = typeof t.destination === "string" ? t.destination : undefined;
        const rawSourceHub = typeof t.sourceHub === "string" ? t.sourceHub : undefined;
        const nameToCode = hubMaps.nameToCode;
        const codeToName = hubMaps.codeToName;
        const resolvedSourceHub = resolveNameToCode(rawSourceHub, nameToCode);
        const resolvedDestination = resolveNameToCode(rawDestination, nameToCode);
        const taskInput: TaskBillingInput = {
            sourceHub: resolvedSourceHub,
            destination: resolvedDestination,
            truckType: typeof t.truckType === "string" ? t.truckType : undefined,
            billingCustomerId: typeof t.billingCustomerId === "string" ? t.billingCustomerId : undefined,
            sourceHubLinkedCustomerId:
                typeof t.sourceHubLinkedCustomerId === "string" ? t.sourceHubLinkedCustomerId : undefined,
            destinationLinkedCustomerId:
                typeof t.destinationLinkedCustomerId === "string" ? t.destinationLinkedCustomerId : undefined,
        };
        const customerId =
            taskInput.billingCustomerId?.trim() ||
            taskInput.sourceHubLinkedCustomerId?.trim() ||
            taskInput.destinationLinkedCustomerId?.trim() ||
            "";
        if (!customerId) {
            throw new HttpsError("failed-precondition", "Task has no linked customer");
        }

        const [rateSnap, fuelSnap, custSnap] = await Promise.all([
            db.collection(COL_RATE_ENTRIES).where("customerId", "==", customerId).get(),
            db.collection(COL_FUEL_ADJ).where("customerId", "==", customerId).get(),
            db.collection(COL_CUSTOMERS).doc(customerId).get(),
        ]);
        const rateEntries = rateSnap.docs.map((d) => mapRateDoc(customerId, d));
        const fuelAdjustments = fuelSnap.docs.map((d) => mapFuelDoc(customerId, d));

        // Re-derive under the same plan-date axis (ADR 0027) the delivery-time snapshot used, so a
        // manual หลัก/เสริม change reprices against the plan month, not the delivery instant.
        const planBillingMs = resolvePlanBillingDateMs(await resolveBillingDateBasis(db, customerId, custSnap), t);
        const billingDateMs = planBillingMs > 0 ? planBillingMs : timestampLikeToMillis(data.deliveredTimestamp);
        const billingDateTs: admin.firestore.Timestamp | null =
            billingDateMs > 0 ? admin.firestore.Timestamp.fromMillis(billingDateMs) : null;

        const tripParts: TripBillingTimestamps = {
            deliveredTimestamp: data.deliveredTimestamp,
            createdAt: data.createdAt,
            billingDateMs: planBillingMs > 0 ? planBillingMs : undefined,
        };

        const noRateError = (): HttpsError => {
            const hubId = extractHubId(taskInput.sourceHub);
            const destination = normalizeDestinationCode(taskInput.destination);
            const vehicleClass = normalizeStoredCode(taskInput.truckType || "4WJ");
            logger.warn("[setTripJobCategory] no matching rate row for target category", {
                tripId,
                taskId,
                targetCategory,
                customerId,
                hubId,
                destination,
                vehicleClass,
                rateRowsForCustomer: rateEntries.length,
            });
            const mismatch = diagnoseRoundPricingMismatch(
                tripParts, taskInput, rateEntries, fuelAdjustments, targetCategory
            );
            return new HttpsError(
                "failed-precondition",
                mismatch
                    ? roundMismatchMessage(mismatch, hubId, destination, vehicleClass)
                    : `No ${targetCategory} rate: ${hubId} → ${destination} (${vehicleClass})`
            );
        };

        // Compute FIRST; only build the write payload if a rate matches the target category.
        let tripUpdate: Record<string, unknown>;
        let newBillingEstimateThb: number;

        const isMultiDelivery = data.isMultiDelivery === true;
        const deliveryStopsProgress = Array.isArray(data.deliveryStopsProgress) ? data.deliveryStopsProgress : [];

        if (isMultiDelivery && deliveryStopsProgress.length >= 2) {
            const stops: DeliveryStopForBilling[] = deliveryStopsProgress
                .filter((stop: any) => stop.destination && stop.status === "delivered")
                .map((stop: any) => ({
                    index: typeof stop.index === "number" ? stop.index : 1,
                    destination: String(stop.destination ?? ""),
                }));
            if (stops.length < 2) {
                throw new HttpsError("failed-precondition", "Multi-delivery trip has < 2 delivered stops");
            }

            // Flat extra-stop service fee (customer_service_fees, feeType "extra_stop") — same lookup
            // as the delivery path so re-derivation matches the original computation exactly.
            let extraStopFeeThb: number | undefined;
            try {
                const feeSnap = await db.collection(COL_SERVICE_FEES).where("customerId", "==", customerId).get();
                const extraStopDoc = feeSnap.docs.find((d) => d.data().feeType === "extra_stop");
                if (extraStopDoc) {
                    const amt = Number(extraStopDoc.data().amountThb ?? 0);
                    if (Number.isFinite(amt) && amt >= 0) extraStopFeeThb = amt;
                }
            } catch (e) {
                logger.warn("[setTripJobCategory] failed to load extra_stop service fee", {
                    customerId,
                    error: String(e),
                });
            }

            const mVehicleClass = normalizeVehicleClass(taskInput.truckType || "4WJ");
            const multiComputed = computeMultiDeliveryBilling(
                tripParts,
                taskInput,
                stops,
                mVehicleClass,
                rateEntries,
                fuelAdjustments,
                extraStopFeeThb,
                targetCategory
            );
            if (!multiComputed) throw noRateError();

            tripUpdate = {
                billingEstimateThb: multiComputed.totalBillingThb,
                billingBaseRateThb: multiComputed.baseRateThb,
                billingStopChargeThb: multiComputed.stopChargeThb,
                billingIsMultiDelivery: true,
                billingLookupHubId: extractHubId(taskInput.sourceHub),
                billingLookupDestination: multiComputed.stopBreakdown[0]?.destination ?? null,
                billingMultiDeliveryBreakdown: multiComputed.stopBreakdown.map((stop) => ({
                    stopIndex: stop.stopIndex,
                    destination: stop.destination,
                    baseRateThb: stop.baseRateThb,
                    finalRateThb: stop.finalRateThb,
                })),
                billingFuelAdjustmentId: multiComputed.fuelAdjustmentId ?? null,
                billingRateMultiplier: multiComputed.rateMultiplier,
                billingAddThbPerTrip: multiComputed.addThbPerTrip,
                billingCustomerId: multiComputed.customerId,
                // Round + band provenance (ADR 0009 §4, ADR 0029) — same set as the delivery path.
                ...roundProvenanceFields(multiComputed),
            };
            newBillingEstimateThb = multiComputed.totalBillingThb;
        } else {
            // Single-delivery. Mirror the delivery path's codeToName retry, but for the explicit
            // target category only (no PRIMARY↔SUPPLEMENTARY fallback — the admin chose the category).
            const computeForCategory = (cat: "PRIMARY" | "SUPPLEMENTARY") => {
                let c = computeTripBillingFromParts(tripParts, taskInput, rateEntries, fuelAdjustments, cat);
                if (!c && codeToName && rawDestination) {
                    const altDest =
                        codeToName.get((resolvedDestination ?? rawDestination).trim()) ??
                        codeToName.get(rawDestination.trim());
                    if (altDest && altDest !== resolvedDestination) {
                        c = computeTripBillingFromParts(
                            tripParts,
                            { ...taskInput, destination: altDest },
                            rateEntries,
                            fuelAdjustments,
                            cat
                        );
                    }
                }
                return c;
            };
            const computed = computeForCategory(targetCategory);
            if (!computed) throw noRateError();

            tripUpdate = {
                billingEstimateThb: computed.finalRateThb,
                billingBaseRateThb: computed.baseRateThb,
                billingRateImportId: computed.rateImportId,
                billingLookupHubId: computed.lookupHubId,
                billingLookupDestination: computed.lookupDestination,
                billingFuelAdjustmentId: computed.fuelAdjustmentId ?? null,
                billingRateMultiplier: computed.rateMultiplier,
                billingAddThbPerTrip: computed.addThbPerTrip,
                billingEffectiveFromDateStr: computed.effectiveFromDateStr ?? null,
                billingCustomerId: computed.customerId,
                // Round + band provenance (ADR 0009 §4, ADR 0029) — same set as the delivery path.
                ...roundProvenanceFields(computed),
            };
            newBillingEstimateThb = computed.finalRateThb;
        }

        // Atomic write: task category (source of truth) + trip snapshot together. billingManualOverride
        // is set explicitly — true re-freezes SUPPLEMENTARY, false un-freezes PRIMARY (so a later
        // recompute is allowed). Compute already succeeded, so no partial-write on the common failure.
        const batch = db.batch();
        batch.update(taskRef, {
            jobCategory: targetCategory,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        batch.update(tripRef, {
            ...tripUpdate,
            // Keep the plan-date axis (ADR 0027) in sync when the price is re-derived here.
            billingDate: billingDateTs,
            jobCategory: targetCategory,
            billingManualOverride: targetCategory === "SUPPLEMENTARY",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        await batch.commit();

        return { ok: true, billingEstimateThb: newBillingEstimateThb };
    }
);

interface BackfillBillingRequest {
    /** Inclusive start date, calendar day in Asia/Bangkok (yyyy-MM-dd). */
    fromDateStr: string;
    /** Inclusive end date, calendar day in Asia/Bangkok (yyyy-MM-dd). */
    toDateStr: string;
    /** Max trip_records documents to read within the deliveredTimestamp range. Default 500, max 2000. */
    maxScan?: number;
    /** Max successful writes per invocation (stops attempting more writes after this). Default 200, max 500. */
    maxWrite?: number;
    /** If true, recompute even trips that already have billingEstimateThb (useful after fuel adjustment changes). */
    forceRecompute?: boolean;
    /** If set, only recompute trips for this customerId. */
    customerId?: string;
}

interface BackfillBillingFailure {
    tripId: string;
    error?: string;
}

interface BackfillBillingResponse {
    scanned: number;
    /** delivered without billingEstimateThb before writes attempted */
    eligible: number;
    written: number;
    /**
     * Of `written`, how many now carry a different price than before. A written row whose price did
     * not move was still re-priced from the rate card in effect on its date — usually the sign that a
     * new price takes effect after that date.
     */
    changed: number;
    /** Frozen prices (เสริม / manual override, ADR-0005) — a forced recompute leaves them as they are. */
    skipped: number;
    failed: number;
    /** Rows left untouched because their period already carries a sent/paid invoice (ADR 0008 §5). */
    blocked: number;
    blockedInvoices: string[];
    failures: BackfillBillingFailure[];
    /** true if eligible > written (more work may remain — widen range or run again) */
    capped: boolean;
}

function bangkokBoundsToTimestamps(fromDateStr: string, toDateStr: string): {
    start: admin.firestore.Timestamp;
    end: admin.firestore.Timestamp;
} {
    const start = new Date(`${fromDateStr.trim()}T00:00:00+07:00`);
    const end = new Date(`${toDateStr.trim()}T23:59:59.999+07:00`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
        throw new HttpsError("invalid-argument", "Invalid fromDateStr / toDateStr");
    }
    return {
        start: admin.firestore.Timestamp.fromDate(start),
        end: admin.firestore.Timestamp.fromDate(end),
    };
}

/**
 * Admin-only: scan delivered trip_records by `deliveredTimestamp` (Bangkok calendar range) and write
 * billing snapshots (same rules as computeTripBillingSnapshot).
 *
 * The scan axis is `deliveredTimestamp`, not `createdAt` (ADR 0008 §3-4): the Billing Document groups
 * an invoice by delivery date, so scanning by creation date recomputed a different set than the
 * invoice contains — a trip created 30 June and delivered 1 July is on the July invoice yet was never
 * touched by a "recompute July" run. That mismatch is why prices appeared not to update.
 *
 * Exception (ADR 0027): when a single **plan-date** customer is targeted, the scan axis is
 * `billingDate` instead, because that customer's invoice is grouped by the plan date. See scanByPlanDate.
 */
export const backfillTripBillingSnapshots = onCall<BackfillBillingRequest, Promise<BackfillBillingResponse>>(
    {
        region: "asia-southeast1",
        enforceAppCheck: false, // Admin-only function protected by auth check; App Check enforcement disabled to avoid web client token issues
        timeoutSeconds: 540,
    },
    async (request): Promise<BackfillBillingResponse> => {
        if (request.auth?.token?.admin !== true) {
            throw new HttpsError("permission-denied", "Admin only");
        }

        const fromDateStr = request.data?.fromDateStr?.trim() ?? "";
        const toDateStr = request.data?.toDateStr?.trim() ?? "";
        if (!fromDateStr || !toDateStr) {
            throw new HttpsError("invalid-argument", "fromDateStr and toDateStr are required (yyyy-MM-dd)");
        }

        const maxScan = Math.min(Math.max(1, request.data?.maxScan ?? 500), 2000);
        const maxWrite = Math.min(Math.max(1, request.data?.maxWrite ?? 200), 500);
        const forceRecompute = request.data?.forceRecompute === true;
        const filterCustomerId = request.data?.customerId?.trim() ?? "";

        const db = admin.firestore();
        const { start, end } = bangkokBoundsToTimestamps(fromDateStr, toDateStr);

        // A plan-date customer (ADR 0027) groups its invoice by `billingDate` (the plan date), not the
        // delivery instant — so a "recompute September" run for such a customer must SCAN by billingDate
        // too, or it would touch a different set of trips than the invoice contains (the same ADR 0008
        // §3 trap, one axis over). Only possible when a single customer is targeted; an "all" run keeps
        // the delivery-date scan since mixed bases cannot share one range.
        let scanByPlanDate = false;
        if (filterCustomerId) {
            try {
                scanByPlanDate = (await resolveBillingDateBasis(db, filterCustomerId)) === "plan";
            } catch (e) {
                logger.warn("[billingSnapshot] backfill could not read customer basis", {
                    filterCustomerId,
                    error: String(e),
                });
            }
        }

        // Surface the real Firestore error rather than a bare INTERNAL (ADR 0008 §8) — both scans need
        // a composite index, and Firestore's message carries the URL that creates it.
        let snap: admin.firestore.QuerySnapshot;
        let hubMaps: HubMaps;
        let locks: Awaited<ReturnType<typeof loadBillingPeriodLocks>>;
        try {
            // No explicit orderBy — the range already implies ascending order.
            const tripQuery = scanByPlanDate
                ? db.collection(COL_TRIP_RECORDS)
                      .where("status", "==", "delivered")
                      .where("billingCustomerId", "==", filterCustomerId)
                      .where("billingDate", ">=", start)
                      .where("billingDate", "<=", end)
                      .limit(maxScan)
                : db.collection(COL_TRIP_RECORDS)
                      .where("status", "==", "delivered")
                      .where("deliveredTimestamp", ">=", start)
                      .where("deliveredTimestamp", "<=", end)
                      .limit(maxScan);
            [snap, hubMaps, locks] = await Promise.all([
                tripQuery.get(),
                buildHubMaps(db),
                loadBillingPeriodLocks(db),
            ]);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            logger.error("[billingSnapshot] backfill query failed", { message });
            throw new HttpsError("failed-precondition", `Trip backfill query failed: ${message}`);
        }

        // Pre-fetch all tasks in parallel to avoid sequential reads in the loop
        const eligibleDocs = snap.docs.filter((doc) => {
            const data = doc.data() as Record<string, unknown>;
            // status is already constrained by the query; keep the guard for defence in depth.
            if (data.status !== "delivered") return false;
            if (filterCustomerId && data.billingCustomerId !== filterCustomerId) return false;
            if (!forceRecompute && typeof data.billingEstimateThb === "number") return false;
            return true;
        });

        const taskIds = [...new Set(
            eligibleDocs
                .map((d) => (d.data() as Record<string, unknown>).taskId)
                .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        )];
        const taskSnapshots = await Promise.all(taskIds.map((id) => db.collection(COL_TASKS).doc(id).get()));
        const taskCache = new Map<string, Record<string, unknown>>();
        taskSnapshots.forEach((snap) => { if (snap.exists) taskCache.set(snap.id, snap.data() as Record<string, unknown>); });

        let eligible = 0;
        let written = 0;
        let changed = 0;
        let skipped = 0;
        let failed = 0;
        let blocked = 0;
        let attempted = 0;
        const blockedInvoices = new Set<string>();
        const failures: BackfillBillingFailure[] = [];
        const rateCache = new Map<string, CustomerBillingCache>();

        for (const doc of eligibleDocs) {
            const data = doc.data() as Record<string, unknown>;
            eligible++;

            if (written >= maxWrite) continue;

            // ADR 0008 §5 — a priced row in a sent/paid period keeps its number. This pre-check
            // skips the read work early on the scan axis; tryWrite… re-checks both the current
            // and the NEW period (a recompute can also move a row into an issued period).
            if (typeof data.billingEstimateThb === "number") {
                const lock = locks.lockFor(
                    typeof data.billingCustomerId === "string" ? data.billingCustomerId : "",
                    // Lock on the same axis the invoice period is built from (ADR 0027).
                    timestampLikeToMillis(scanByPlanDate ? data.billingDate : data.deliveredTimestamp)
                );
                if (lock) {
                    blocked++;
                    blockedInvoices.add(lock.invoiceNumber);
                    continue;
                }
            }

            attempted++;
            const priceBefore = typeof data.billingEstimateThb === "number" ? data.billingEstimateThb : null;
            const result = await tryWriteBillingSnapshotFromTripData(
                db, doc.id, data, doc.ref, hubMaps, forceRecompute, rateCache, taskCache,
                forceRecompute ? locks : undefined
            );
            if (result.blockedInvoiceNumber) {
                blocked++;
                blockedInvoices.add(result.blockedInvoiceNumber);
            } else if (result.ok === true && result.skipped !== true && result.billingEstimateThb != null) {
                written++;
                if (result.billingEstimateThb !== priceBefore) changed++;
            } else if (result.skipped === true) {
                skipped++;
            } else {
                failed++;
                if (failures.length < 25) {
                    failures.push({ tripId: doc.id, error: result.error });
                }
            }
        }

        return {
            scanned: snap.size,
            eligible,
            written,
            changed,
            skipped,
            failed,
            blocked,
            blockedInvoices: [...blockedInvoices],
            failures,
            capped: eligible > attempted,
        };
    }
);

interface NormalizeVehicleClassRequest {
    /** Max customer_rate_entries to scan. Default 5000, max 10000. */
    maxScan?: number;
    /** Max updates per invocation. Default 500, max 1000. */
    maxUpdate?: number;
}

interface NormalizeVehicleClassResponse {
    scanned: number;
    /** Entries with non-standard vehicle class requiring normalization */
    needsUpdate: number;
    /** Successfully updated entries */
    updated: number;
    /** List of updates performed (format, old→new) */
    samples: Array<{ docId: string; old: string; new: string }>;
    /** true if needsUpdate > updated (more work may remain) */
    capped: boolean;
}

/**
 * Admin-only: normalize vehicle class values in all customer_rate_entries.
 * Converts full names (e.g., "4 WHEELS JUMBO") to short codes (e.g., "4WJ").
 */
export const normalizeRateEntryVehicleClasses = onCall<
    NormalizeVehicleClassRequest,
    Promise<NormalizeVehicleClassResponse>
>(
    {
        region: "asia-southeast1",
        enforceAppCheck: false,
    },
    async (request): Promise<NormalizeVehicleClassResponse> => {
        if (request.auth?.token?.admin !== true) {
            throw new HttpsError("permission-denied", "Admin only");
        }

        const maxScan = Math.min(Math.max(1, request.data?.maxScan ?? 5000), 10000);
        const maxUpdate = Math.min(Math.max(1, request.data?.maxUpdate ?? 500), 1000);

        const db = admin.firestore();
        const snap = await db.collection(COL_RATE_ENTRIES).limit(maxScan).get();

        let needsUpdate = 0;
        let updated = 0;
        const samples: Array<{ docId: string; old: string; new: string }> = [];

        for (const doc of snap.docs) {
            const data = doc.data() as Record<string, unknown>;
            const old = String(data.vehicleClass ?? "4WJ").trim().toUpperCase();
            const normalized = normalizeVehicleClass(old);

            if (old !== normalized) {
                needsUpdate++;
                if (updated < maxUpdate) {
                    await doc.ref.update({ vehicleClass: normalized });
                    updated++;
                    if (samples.length < 10) {
                        samples.push({ docId: doc.id, old, new: normalized });
                    }
                }
            }
        }

        return {
            scanned: snap.size,
            needsUpdate,
            updated,
            samples,
            capped: needsUpdate > updated,
        };
    }
);

/**
 * Scheduled: auto-compute billing for recently delivered trips that have no billing yet.
 * Runs every 15 minutes. Scans trips delivered in the last 30 minutes (double the interval
 * for overlap safety). Idempotent — skips trips that already have billingEstimateThb set.
 *
 * Note: a Firestore document trigger cannot be used here because the Firestore database is
 * in asia-southeast3 (Jakarta), which is not a supported Cloud Functions region.
 */
export const autoComputeBillingOnDelivery = onSchedule(
    {
        schedule: "every 15 minutes",
        region: "asia-southeast1",
        timeoutSeconds: 540,
    },
    async () => {
        if (goPricesBilling()) {
            logger.info("[autoComputeBilling] skipped: the Go API prices delivered trips (billing.compute, mv-go P3)");
            return;
        }
        const db = admin.firestore();
        const windowMs = 30 * 60 * 1000; // 30-minute look-back window
        const since = admin.firestore.Timestamp.fromMillis(Date.now() - windowMs);

        const [snap, hubMaps] = await Promise.all([
            db.collection(COL_TRIP_RECORDS)
                .where("status", "==", "delivered")
                .where("deliveredTimestamp", ">=", since)
                .limit(100)
                .get(),
            buildHubMaps(db),
        ]);

        let written = 0;
        let failed = 0;

        for (const doc of snap.docs) {
            const data = doc.data() as Record<string, unknown>;
            if (typeof data.billingEstimateThb === "number") continue; // already billed

            const result = await tryWriteBillingSnapshotFromTripData(db, doc.id, data, doc.ref, hubMaps);
            if (result.ok && !result.skipped) {
                written++;
                logger.info("[autoComputeBilling] billing written", {
                    tripId: doc.id,
                    billingEstimateThb: result.billingEstimateThb,
                });
            } else if (!result.ok) {
                failed++;
                logger.warn("[autoComputeBilling] billing failed", { tripId: doc.id, error: result.error });
            }
        }

        logger.info("[autoComputeBilling] run complete", { scanned: snap.size, written, failed });
    }
);
