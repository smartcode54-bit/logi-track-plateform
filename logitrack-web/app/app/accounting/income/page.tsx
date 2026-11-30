"use client";
import { PagePermissionGuard } from "@/components/page-permission-guard"
import { CAPABILITIES } from "@/lib/capabilities"

import { useCallback, useEffect, useMemo, useState } from "react";
import { endOfDay, format, isWithinInterval, startOfDay, subDays } from "date-fns";
import { enUS, th as thDateLocale } from "date-fns/locale";
import { collection, doc, getDoc, getDocs, limit, orderBy, query, where, documentId, updateDoc, Timestamp } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import * as XLSX from "xlsx";
import {
    AlertTriangle,
    ChevronLeft,
    ChevronRight,
    DollarSign,
    Download,
    Hash,
    Loader2,
    Pencil,
    RefreshCw,
    TrendingUp,
    Wand2,
} from "lucide-react";
import { db, functions } from "@/firebase/client";
import { COLLECTIONS } from "@/lib/collections";
import { useLanguage } from "@/context/language";
import { useAuth } from "@/context/auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { DateOnlyRangePicker, parseDateOnly } from "@/components/ui/date-range-picker";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getCustomers } from "@/features/customers/api/customers";
import type { Customer } from "@/validate/customerSchema";
import { SOC_DESTINATIONS, normalizeSocIdToKey } from "@/validate/taskSchema";
import {
    extractHubId,
    normalizeDestinationCode,
    computeTripBilling,
    fetchRateEntriesForCustomers,
    fetchFuelAdjustmentsForCustomers,
    fetchBillingDateBasisForCustomers,
    type BillingDateBasis,
    type BillingRateEntry,
    type FuelRateAdjustment,
} from "@/lib/billingRates";
import type { Task } from "@/validate/taskSchema";
import type { TripRecord } from "@/validate/tripRecordSchema";
import { primaryHubLabelFromFirestoreData } from "@/lib/hubDisplay";
import { resolveDisplayJobCategory } from "@/lib/jobCategory";
import { EditBillingDialog } from "@/features/accounting";
import { toast } from "sonner";
import {
    PLACE_FILTER_ALL,
    buildPlaceFilterOptions,
    rowMatchesPlaceFilter,
    type PlaceMaps,
} from "@/lib/placeFilter";
import { PlaceFilterCombobox } from "@/components/place-filter-combobox";

type HubNameMap = Map<string, string>;

interface CustomerSummary {
    customerId: string;
    customerName: string;
    tripCount: number;
    totalIncome: number;
}

interface MultiDeliveryBreakdownItem {
    stopIndex: number;
    destination: string;
    baseRateThb: number;
    dropFeeThb: number;
    finalRateThb: number;
}

/** "trip" = standard delivered trip, "multi_drop" = multi-delivery trip, "standby" = standby event */
type IncomeRecordType = "trip" | "multi_drop" | "standby";

interface IncomeRow {
    id: string;
    recordType: IncomeRecordType;
    spxTripId?: string;
    billingEstimateThb?: number;
    billingBaseRateThb?: number;
    billingRateImportId?: string;
    billingLookupHubId?: string;
    billingLookupDestination?: string;
    billingRateMultiplier?: number;
    billingAddThbPerTrip?: number;
    billingFuelAdjustmentId?: string;
    billingEffectiveFromDateStr?: string;
    billingCustomerId?: string;
    truckType?: string;
    /** Needed for the ADR 0010 trip → task fallback when the trip's own cache is blank. */
    taskId?: string;
    jobCategory?: "PRIMARY" | "SUPPLEMENTARY";
    deliveredTimestamp?: Date;
    /** Plan date used as the billing axis for plan-basis customers (ADR 0027). */
    billingDate?: Date;
    billingIsMultiDelivery?: boolean;
    totalDeliveryStops?: number;
    billingMultiDeliveryBreakdown?: MultiDeliveryBreakdownItem[];
    // Standby-specific
    driverName?: string;
    durationMinutes?: number;
}

import type { MissingBillingRow } from "@/features/accounting";
export type { MissingBillingRow };

function toDate(value: unknown): Date | undefined {
    if (!value) return undefined;
    if (value instanceof Date) return value;
    if (typeof (value as { toDate?: () => Date }).toDate === "function") {
        return (value as { toDate: () => Date }).toDate();
    }
    if (typeof value === "string" || typeof value === "number") {
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? undefined : d;
    }
    return undefined;
}

function toNumber(value: unknown): number | undefined {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

function getDestinationDisplayName(code: string | undefined | null, hubNameMap: HubNameMap): string {
    if (!code) return "";
    const trimmed = code.trim();
    const upper = trimmed.toUpperCase();
    const norm = normalizeDestinationCode(trimmed);
    const fromMap = (k: string) => hubNameMap.get(k);
    if (norm && fromMap(norm)) return fromMap(norm)!;
    if (fromMap(upper)) return fromMap(upper)!;
    if (trimmed !== upper && fromMap(trimmed)) return fromMap(trimmed)!;
    const socKey = normalizeSocIdToKey(upper);
    if (socKey && (SOC_DESTINATIONS as Record<string, string>)[socKey]) {
        return (SOC_DESTINATIONS as Record<string, string>)[socKey];
    }
    const dashIdx = upper.indexOf("-");
    if (dashIdx > 0) {
        return upper.slice(dashIdx + 1);
    }
    return norm || upper;
}

function resolveHubName(hubId: string | undefined | null, hubNameMap: HubNameMap): string {
    if (!hubId) return "";
    const name = hubNameMap.get(hubId);
    return name || hubId;
}

/** Extra keys so billing destination codes (e.g. SPK890103) resolve to hub rows whose source_id includes a Thai suffix. */
function extraDestinationLookupKeys(sourceId: string): string[] {
    const u = sourceId.trim().toUpperCase();
    const norm = normalizeDestinationCode(sourceId);
    if (!norm || norm === u) return [];
    if (/^SPK-[A-Z0-9]+$/.test(u)) return [];
    return [norm];
}

interface BackfillBillingResponse {
    scanned: number;
    eligible: number;
    written: number;
    skipped: number;
    failed: number;
    failures: { tripId: string; error?: string }[];
    capped: boolean;
}

/** The origin a row can be filtered by (ADR 0006): the billed source hub. Standby carries none. */
function incomeRowOrigins(row: IncomeRow): Array<string | undefined> {
    return row.recordType === "standby" ? [] : [row.billingLookupHubId];
}

/**
 * The destinations a row can be filtered by. A multi-drop trip matches by ANY billed stop
 * (ADR 0006 §5), not just its base leg — otherwise it is unfindable by the stops it served.
 */
function incomeRowDestinations(row: IncomeRow): Array<string | undefined> {
    if (row.recordType === "standby") return [];
    const stops = (row.billingMultiDeliveryBreakdown ?? []).map((s) => s.destination).filter(Boolean);
    return stops.length > 0 ? stops : [row.billingLookupDestination];
}

function chunkArray<T>(arr: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
        chunks.push(arr.slice(i, i + size));
    }
    return chunks;
}

let _hubNameCache: HubNameMap | null = null;
let _hubNameToCodeCache: Map<string, string> | null = null;

function clearHubCache() {
    _hubNameCache = null;
    _hubNameToCodeCache = null;
}

export default function AccountingIncomePage() {
    const { t, language } = useLanguage();
    const dateLocale = language === "th" ? thDateLocale : enUS;
    const auth = useAuth();
    const isAdmin = auth?.customClaims?.admin === true;
    const [loading, setLoading] = useState(true);
    const [rows, setRows] = useState<IncomeRow[]>([]);
    const [missingRows, setMissingRows] = useState<MissingBillingRow[]>([]);
    const [customers, setCustomers] = useState<(Customer & { id: string })[]>([]);
    const [filterCustomerId, setFilterCustomerId] = useState("all");
    const [filterDateFrom, setFilterDateFrom] = useState("");
    const [filterDateTo, setFilterDateTo] = useState("");
    const [backfillFrom, setBackfillFrom] = useState(() => format(subDays(new Date(), 89), "yyyy-MM-dd"));
    const [backfillTo, setBackfillTo] = useState(() => format(new Date(), "yyyy-MM-dd"));
    const [backfillRunning, setBackfillRunning] = useState(false);
    const [backfillForce, setBackfillForce] = useState(false);
    const [backfillResult, setBackfillResult] = useState<BackfillBillingResponse | null>(null);
    const [backfillError, setBackfillError] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<string>("with-billing");
    const [currentPage, setCurrentPage] = useState(1);
    const [pageSize, setPageSize] = useState(25);
    const [showSummary, setShowSummary] = useState(false);
    const [hubNameMap, setHubNameMap] = useState<HubNameMap>(new Map());
    const [editingDeliveredId, setEditingDeliveredId] = useState<string | null>(null);
    const [editingDeliveredValue, setEditingDeliveredValue] = useState("");
    const [savingDeliveredId, setSavingDeliveredId] = useState<string | null>(null);
    // Plan-date (billing axis) inline edit for plan-basis customers (ADR 0027). Writes the plan date
    // to the TASK (single source of truth = tasks.date) then force-recomputes so the trip re-derives
    // its billingDate + price under the correct plan-date round — used to hand-fix pre-feature trips.
    const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
    const [editingPlanValue, setEditingPlanValue] = useState("");
    const [savingPlanId, setSavingPlanId] = useState<string | null>(null);
    const handleSavePlanDate = async (tripId: string, taskId?: string) => {
        if (!editingPlanValue) return;
        if (!taskId) { toast.error(t("accounting.income.planDate.noTask", "ไม่พบงาน (task) ของเที่ยวนี้ แก้วันแผนงานไม่ได้")); return; }
        const d = new Date(`${editingPlanValue}T00:00:00`);
        if (Number.isNaN(d.getTime())) { toast.error(t("accounting.income.planDate.invalid", "วันที่ไม่ถูกต้อง")); return; }
        setSavingPlanId(tripId);
        try {
            await updateDoc(doc(db, COLLECTIONS.TASKS, taskId), {
                date: Timestamp.fromDate(d),
                dateStr: format(d, "ddMMyyyy"),
                updatedAt: Timestamp.now(),
            });
            const recompute = httpsCallable<
                { tripId: string; forceRecompute: boolean },
                { ok: boolean; error?: string; blockedInvoiceNumber?: string }
            >(functions, "computeTripBillingSnapshot");
            const { data: result } = await recompute({ tripId, forceRecompute: true });
            // The plan date is saved on the task either way; but if the server refused to reprice
            // (issued invoice — ADR 0008 §5 — or no rate), the trip still bills in its old period.
            if (!result.ok) {
                toast.error(
                    result.blockedInvoiceNumber
                        ? t("accounting.income.planDate.blocked", { invoiceNumber: result.blockedInvoiceNumber })
                        : t("accounting.income.planDate.saveFailed", "บันทึกไม่สำเร็จ") + ": " + (result.error ?? "")
                );
                setEditingPlanId(null);
                await loadData();
                return;
            }
            setRows((prev) => prev.map((r) => r.id === tripId ? { ...r, billingDate: d } : r));
            toast.success(t("accounting.income.planDate.saved", "บันทึกวันแผนงานและคำนวณบิลใหม่แล้ว"));
            setEditingPlanId(null);
            await loadData();
        } catch (e) {
            toast.error(t("accounting.income.planDate.saveFailed", "บันทึกไม่สำเร็จ") + ": " + String(e));
        } finally {
            setSavingPlanId(null);
        }
    };
    const handleSaveDeliveredDate = async (tripId: string) => {
        if (!editingDeliveredValue) return;
        const d = new Date(editingDeliveredValue);
        if (Number.isNaN(d.getTime())) { toast.error("วันที่ไม่ถูกต้อง"); return; }
        setSavingDeliveredId(tripId);
        try {
            await updateDoc(doc(db, COLLECTIONS.TRIP_RECORDS, tripId), {
                deliveredTimestamp: Timestamp.fromDate(d),
            });
            setRows((prev) => prev.map((r) => r.id === tripId ? { ...r, deliveredTimestamp: d } : r));
            toast.success("บันทึกวันที่ส่งสำเร็จ");
            setEditingDeliveredId(null);
        } catch (e) {
            toast.error("บันทึกไม่สำเร็จ: " + String(e));
        } finally {
            setSavingDeliveredId(null);
        }
    };

    // Missing billing tab state
    const [filterRecordType, setFilterRecordType] = useState<"all" | IncomeRecordType>("all");
    const [filterOrigin, setFilterOrigin] = useState<string>(PLACE_FILTER_ALL);
    const [filterDestination, setFilterDestination] = useState<string>(PLACE_FILTER_ALL);
    /** hub display name → source_id; the ONLY direction place resolution uses (ADR 0006 rule 1). */
    const [hubNameToCodeMap, setHubNameToCodeMap] = useState<Map<string, string>>(new Map());
    const [missingFilterStatus, setMissingFilterStatus] = useState<"all" | "canFix" | "needRateCard">("all");
    const [missingFilterReason, setMissingFilterReason] = useState<string>("all");
    const [missingPage, setMissingPage] = useState(1);
    const [missingPageSize, setMissingPageSize] = useState(25);
    const [editBillingRow, setEditBillingRow] = useState<MissingBillingRow | null>(null);

    const loadData = async () => {
        setLoading(true);
        try {
            const customerList = await getCustomers();
            setCustomers(customerList as (Customer & { id: string })[]);
            const customerMap = new Map<string, Customer & { id: string }>();
            (customerList as (Customer & { id: string })[]).forEach((c) => customerMap.set(c.id, c));

            let hubNames = _hubNameCache;
            let hubNameToCode = _hubNameToCodeCache;
            if (!hubNames) {
                const hubsSnap = await getDocs(collection(db, COLLECTIONS.HUBS));
                hubNames = new Map<string, string>();
                hubNameToCode = new Map<string, string>();
                hubsSnap.docs.forEach((hubDoc) => {
                    const hd = hubDoc.data() as Record<string, unknown>;
                    const sourceId = String(hd.source_id ?? hd.hubId ?? hd.hubCode ?? "").trim();
                    if (!sourceId) return;
                    const label = primaryHubLabelFromFirestoreData(hd);
                    const displayName = label.trim() || sourceId;
                    const keys = new Set<string>();
                    keys.add(sourceId);
                    keys.add(sourceId.toUpperCase());
                    for (const extra of extraDestinationLookupKeys(sourceId)) {
                        keys.add(extra);
                    }
                    for (const k of keys) {
                        if (k) hubNames!.set(k, displayName);
                    }
                    // Build reverse map: display name / Thai / English names → PDP code
                    for (const nameField of ["source_name_th", "source_name_en", "hubName"] as const) {
                        const n = typeof hd[nameField] === "string" ? (hd[nameField] as string).trim() : "";
                        if (n && !hubNameToCode!.has(n)) hubNameToCode!.set(n, sourceId);
                    }
                    if (displayName !== sourceId && !hubNameToCode!.has(displayName)) {
                        hubNameToCode!.set(displayName, sourceId);
                    }
                });
                _hubNameCache = hubNames;
                _hubNameToCodeCache = hubNameToCode;
            } else if (!hubNameToCode) {
                // Build reverse from cached code→name map
                hubNameToCode = new Map<string, string>();
                hubNames.forEach((name, code) => {
                    if (!hubNameToCode!.has(name)) hubNameToCode!.set(name, code);
                });
                _hubNameToCodeCache = hubNameToCode;
            }
            setHubNameMap(hubNames);
            setHubNameToCodeMap(hubNameToCode ?? new Map());

            const snap = await getDocs(
                query(
                    collection(db, COLLECTIONS.TRIP_RECORDS),
                    where("status", "==", "delivered"),
                    orderBy("createdAt", "desc"),
                    limit(500)
                )
            );

            const withBilling: IncomeRow[] = [];
            const withoutBilling: { tripDoc: { id: string; data: Record<string, unknown> } }[] = [];

            snap.docs.forEach((docSnap) => {
                const d = docSnap.data();
                if (typeof d.billingEstimateThb === "number") {
                    const breakdown = Array.isArray(d.billingMultiDeliveryBreakdown)
                        ? (d.billingMultiDeliveryBreakdown as Array<unknown>).map((item) => {
                              const i = item as Record<string, unknown>;
                              return {
                                  stopIndex: Number(i.stopIndex ?? 0),
                                  destination: String(i.destination ?? ""),
                                  baseRateThb: Number(i.baseRateThb ?? 0),
                                  dropFeeThb: Number(i.dropFeeThb ?? 0),
                                  finalRateThb: Number(i.finalRateThb ?? 0),
                              };
                          })
                        : undefined;
                    withBilling.push({
                        id: docSnap.id,
                        recordType: d.billingIsMultiDelivery === true ? "multi_drop" : "trip",
                        spxTripId: d.spxTripId ? String(d.spxTripId) : undefined,
                        billingEstimateThb: toNumber(d.billingEstimateThb),
                        billingBaseRateThb: toNumber(d.billingBaseRateThb),
                        billingRateImportId: d.billingRateImportId ? String(d.billingRateImportId) : undefined,
                        billingLookupHubId: d.billingLookupHubId ? String(d.billingLookupHubId) : undefined,
                        billingLookupDestination: d.billingLookupDestination
                            ? String(d.billingLookupDestination)
                            : undefined,
                        billingRateMultiplier: toNumber(d.billingRateMultiplier),
                        billingAddThbPerTrip: toNumber(d.billingAddThbPerTrip),
                        billingFuelAdjustmentId: d.billingFuelAdjustmentId
                            ? String(d.billingFuelAdjustmentId)
                            : undefined,
                        billingEffectiveFromDateStr: d.billingEffectiveFromDateStr
                            ? String(d.billingEffectiveFromDateStr)
                            : undefined,
                        billingCustomerId: d.billingCustomerId ? String(d.billingCustomerId) : undefined,
                        truckType: d.truckType ? String(d.truckType) : undefined,
                        taskId: typeof d.taskId === "string" && d.taskId.trim() ? d.taskId : undefined,
                        // Left raw here; the trip → task fallback runs below, once the tasks are loaded.
                        jobCategory: resolveDisplayJobCategory(d.jobCategory),
                        deliveredTimestamp: toDate(d.deliveredTimestamp),
                        billingDate: toDate(d.billingDate),
                        billingIsMultiDelivery: d.billingIsMultiDelivery === true,
                        totalDeliveryStops: typeof d.totalDeliveryStops === "number" ? d.totalDeliveryStops : undefined,
                        billingMultiDeliveryBreakdown: breakdown,
                    });
                } else {
                    withoutBilling.push({ tripDoc: { id: docSnap.id, data: d as Record<string, unknown> } });
                }
            });

            // Load completed standby records with billing already computed
            // Wrapped in try-catch: index may still be building after first deploy
            try {
                const standbySnap = await getDocs(
                    query(
                        collection(db, COLLECTIONS.STANDBY_RECORDS),
                        where("status", "==", "completed"),
                        orderBy("createdAt", "desc"),
                        limit(300)
                    )
                );
                standbySnap.docs.forEach((docSnap) => {
                    const d = docSnap.data();
                    if (typeof d.billingEstimateThb !== "number") return;
                    withBilling.push({
                        id: docSnap.id,
                        recordType: "standby",
                        billingEstimateThb: toNumber(d.billingEstimateThb),
                        billingCustomerId: d.billingCustomerId ? String(d.billingCustomerId) : undefined,
                        billingRateImportId: d.billingRateEntryId ? String(d.billingRateEntryId) : undefined,
                        billingEffectiveFromDateStr: d.billingEffectiveFromDateStr
                            ? String(d.billingEffectiveFromDateStr)
                            : undefined,
                        deliveredTimestamp: toDate(d.endedAt ?? d.startedAt ?? d.createdAt),
                        driverName: d.driverName ? String(d.driverName) : undefined,
                        durationMinutes: typeof d.durationMinutes === "number" ? d.durationMinutes : undefined,
                    });
                });
            } catch (standbyErr) {
                console.warn("[income] standby_records query failed (index may still be building):", standbyErr);
            }

            // Tasks are needed for two independent reasons, so they are fetched once, together:
            //   1. every unbilled trip, to compute why its billing is missing;
            //   2. any *billed* trip whose own jobCategory cache is blank, for the ADR 0010 R2
            //      trip → task fallback. Only those trips are looked up, not all 500 — legacy trips
            //      billed before billing started writing jobCategory are the minority.
            // Standby rows are excluded: a standby event has no task and no หลัก/เสริม at all.
            const missingTaskIds = new Set<string>();
            withoutBilling.forEach(({ tripDoc }) => {
                const id = tripDoc.data.taskId;
                if (typeof id === "string" && id.trim().length > 0) missingTaskIds.add(id);
            });
            const fallbackTaskIds = new Set<string>();
            withBilling.forEach((row) => {
                if (row.recordType === "standby" || row.jobCategory || !row.taskId) return;
                fallbackTaskIds.add(row.taskId);
            });

            const taskMap = new Map<string, Task>();
            const taskIdsToLoad = [...new Set([...missingTaskIds, ...fallbackTaskIds])];
            if (taskIdsToLoad.length > 0) {
                const taskChunks = chunkArray(taskIdsToLoad, 30);
                const taskSnapshots = await Promise.all(
                    taskChunks.map(chunk =>
                        getDocs(query(collection(db, COLLECTIONS.TASKS), where(documentId(), "in", chunk)))
                    )
                );
                taskSnapshots.forEach(snap => {
                    snap.docs.forEach(d => {
                        taskMap.set(d.id, d.data() as Task);
                    });
                });
            }

            setRows(
                withBilling.map((row) => {
                    if (row.recordType === "standby" || row.jobCategory || !row.taskId) return row;
                    const resolved = resolveDisplayJobCategory(
                        undefined,
                        taskMap.get(row.taskId)?.jobCategory
                    );
                    return resolved ? { ...row, jobCategory: resolved } : row;
                })
            );

            if (withoutBilling.length > 0) {
                // Scoped to the unbilled trips' tasks only — pulling rate cards for customers that
                // appear solely via the jobCategory fallback would be wasted reads.
                const customerIdsFromTasks = new Set<string>();
                missingTaskIds.forEach((taskId) => {
                    const task = taskMap.get(taskId);
                    if (!task) return;
                    if (task.sourceHubLinkedCustomerId) customerIdsFromTasks.add(task.sourceHubLinkedCustomerId);
                    if (task.destinationLinkedCustomerId) customerIdsFromTasks.add(task.destinationLinkedCustomerId);
                });

                let rateEntries: BillingRateEntry[] = [];
                let fuelAdjustments: FuelRateAdjustment[] = [];
                // Plan-basis customers (CJSF, ADR 0027) take the fuel round of the PLAN date, not of
                // the delivery — without this the preview picks a different round than the server.
                let basisByCustomer = new Map<string, BillingDateBasis>();
                if (customerIdsFromTasks.size > 0) {
                    [rateEntries, fuelAdjustments, basisByCustomer] = await Promise.all([
                        fetchRateEntriesForCustomers(db, [...customerIdsFromTasks]),
                        fetchFuelAdjustmentsForCustomers(db, [...customerIdsFromTasks]),
                        fetchBillingDateBasisForCustomers(db, [...customerIdsFromTasks]),
                    ]);
                }

                const missingBillingRows: MissingBillingRow[] = withoutBilling.map(({ tripDoc }) => {
                    const d = tripDoc.data;
                    const taskId = typeof d.taskId === "string" ? d.taskId : undefined;
                    const task = taskId ? taskMap.get(taskId) : undefined;

                    // หลัก/เสริม resolved trip → task (ADR 0010): the trip's own value wins; fall back
                    // to the authoritative task value; undefined ⇒ the UI shows the "unverified" marker.
                    const resolvedJobCategory = resolveDisplayJobCategory(d.jobCategory, task?.jobCategory);

                    const sourceHub = task?.sourceHub ?? undefined;
                    const destination = task?.destination ?? undefined;
                    const truckType = task?.truckType ?? undefined;
                    const customerId = task?.sourceHubLinkedCustomerId ?? task?.destinationLinkedCustomerId ?? undefined;
                    const customer = customerId ? customerMap.get(customerId) : undefined;

                    const lookupHubId = extractHubId(sourceHub);
                    // Resolve display name → PDP code before normalizing
                    const rawDest = destination?.trim() ?? "";
                    const resolvedDest = rawDest && hubNameToCode
                        ? (hubNameToCode.get(rawDest) ?? rawDest)
                        : rawDest;
                    const lookupDestination = normalizeDestinationCode(resolvedDest);
                    const lookupVehicleClass = (truckType ?? "4WJ").trim().toUpperCase();

                    let computedRate: number | undefined;
                    let failureReason: string | undefined;

                    if (!taskId) {
                        failureReason = t("accounting.income.missing.noTaskId");
                    } else if (!task) {
                        failureReason = t("accounting.income.missing.taskNotFound");
                    } else if (!customerId) {
                        failureReason = t("accounting.income.missing.noCustomer");
                    } else {
                        const tripRecord: TripRecord = {
                            deliveredTimestamp: d.deliveredTimestamp,
                            createdAt: d.createdAt,
                        } as TripRecord;
                        // Pass resolved destination so billing lookup matches rate card PDP codes
                        const resolvedTask = resolvedDest !== destination ? { ...task, destination: resolvedDest } : task;
                        const billing = computeTripBilling(
                            tripRecord,
                            resolvedTask,
                            rateEntries,
                            fuelAdjustments,
                            basisByCustomer
                        );
                        if (billing) {
                            computedRate = billing.finalRateThb;
                        } else {
                            const matchingRates = rateEntries.filter(
                                (r) =>
                                    r.customerId === customerId &&
                                    r.hubId === lookupHubId &&
                                    r.destinationCode === lookupDestination
                            );
                            if (matchingRates.length === 0) {
                                failureReason = t("accounting.income.missing.noRateEntry", {
                                    hubId: lookupHubId || "—",
                                    destination: lookupDestination || "—",
                                    vehicleClass: lookupVehicleClass,
                                });
                            } else {
                                failureReason = t("accounting.income.missing.vehicleClassMismatch", {
                                    vehicleClass: lookupVehicleClass,
                                });
                            }
                        }
                    }

                    return {
                        id: tripDoc.id,
                        spxTripId: d.spxTripId ? String(d.spxTripId) : undefined,
                        taskId,
                        deliveredTimestamp: toDate(d.deliveredTimestamp),
                        createdAt: toDate(d.createdAt),
                        sourceHub,
                        destination,
                        truckType,
                        customerId,
                        customerName: customer?.name ?? customer?.code ?? customerId,
                        lookupHubId,
                        lookupDestination,
                        lookupVehicleClass,
                        computedRate,
                        failureReason,
                        jobCategory: resolvedJobCategory,
                        planDate: toDate((task as { date?: unknown } | undefined)?.date),
                        billingDateBasis: customerId ? basisByCustomer.get(customerId) : undefined,
                    };
                });

                setMissingRows(missingBillingRows);
            } else {
                setMissingRows([]);
            }
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void loadData();
    }, []);

    const customerNameById = useMemo(() => {
        const m = new Map<string, string>();
        customers.forEach((c) => m.set(c.id, c.name?.trim() || c.code || c.id));
        return m;
    }, [customers]);

    // Origin / destination filter (ADR 0006 — same resolver as Driver Monitor): one hub is one
    // option however it was spelled; options come from the loaded rows, never the hubs master.
    const placeMaps = useMemo<PlaceMaps>(
        () => ({ codeToLabel: Object.fromEntries(hubNameMap), nameToCode: hubNameToCodeMap }),
        [hubNameMap, hubNameToCodeMap]
    );
    const originFilterOptions = useMemo(
        () => buildPlaceFilterOptions(rows.map(incomeRowOrigins), placeMaps),
        [rows, placeMaps]
    );
    const destinationFilterOptions = useMemo(
        () => buildPlaceFilterOptions(rows.map(incomeRowDestinations), placeMaps),
        [rows, placeMaps]
    );

    const filteredRows = useMemo(() => {
        let list = rows;
        if (filterCustomerId !== "all") {
            list = list.filter((r) => r.billingCustomerId === filterCustomerId);
        }
        if (filterRecordType !== "all") {
            list = list.filter((r) => r.recordType === filterRecordType);
        }
        if (filterOrigin !== PLACE_FILTER_ALL) {
            list = list.filter((r) => rowMatchesPlaceFilter(incomeRowOrigins(r), filterOrigin, placeMaps));
        }
        if (filterDestination !== PLACE_FILTER_ALL) {
            list = list.filter((r) =>
                rowMatchesPlaceFilter(incomeRowDestinations(r), filterDestination, placeMaps)
            );
        }
        if (filterDateFrom.trim() && filterDateTo.trim()) {
            const fromRaw = parseDateOnly(filterDateFrom);
            const toRaw = parseDateOnly(filterDateTo);
            if (fromRaw && toRaw) {
                const from = startOfDay(fromRaw);
                const to = endOfDay(toRaw);
                if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime())) {
                    list = list.filter((r) => {
                        const d = r.deliveredTimestamp;
                        if (!d) return false;
                        return isWithinInterval(d, { start: from, end: to });
                    });
                }
            }
        }
        return list;
    }, [
        rows,
        filterCustomerId,
        filterRecordType,
        filterOrigin,
        filterDestination,
        placeMaps,
        filterDateFrom,
        filterDateTo,
    ]);

    const totalIncome = useMemo(
        () => filteredRows.reduce((sum, row) => sum + (row.billingEstimateThb ?? 0), 0),
        [filteredRows]
    );
    const avgIncome = filteredRows.length ? totalIncome / filteredRows.length : 0;

    // Pagination
    const totalPages = Math.ceil(filteredRows.length / pageSize);
    const paginatedRows = useMemo(() => {
        const startIdx = (currentPage - 1) * pageSize;
        return filteredRows.slice(startIdx, startIdx + pageSize);
    }, [filteredRows, currentPage, pageSize]);

    // Reset to page 1 when filters change
    useEffect(() => {
        setCurrentPage(1);
    }, [filterCustomerId, filterRecordType, filterOrigin, filterDestination, filterDateFrom, filterDateTo]);

    // Computable trips (green rows in Missing Billing tab)
    const computableMissingRows = useMemo(
        () => missingRows.filter((r) => r.computedRate != null && !r.failureReason),
        [missingRows]
    );
    const uncomputableMissingRows = useMemo(
        () => missingRows.filter((r) => r.computedRate == null || r.failureReason),
        [missingRows]
    );

    // Extract unique failure reasons for filter dropdown
    const missingReasons = useMemo(() => {
        const reasons = new Set<string>();
        missingRows.forEach((r) => {
            if (r.failureReason) {
                reasons.add(r.failureReason);
            } else if (r.computedRate != null) {
                reasons.add("canCompute");
            }
        });
        return Array.from(reasons).sort();
    }, [missingRows]);

    // Filtered missing rows based on status filter
    const filteredMissingRows = useMemo(() => {
        let filtered = missingRows;

        if (missingFilterStatus === "canFix") {
            filtered = computableMissingRows;
        } else if (missingFilterStatus === "needRateCard") {
            filtered = uncomputableMissingRows;
        }

        if (missingFilterReason !== "all") {
            filtered = filtered.filter((r) => {
                if (missingFilterReason === "canCompute") {
                    return r.computedRate != null && !r.failureReason;
                }
                return r.failureReason === missingFilterReason;
            });
        }

        return filtered;
    }, [missingRows, computableMissingRows, uncomputableMissingRows, missingFilterStatus, missingFilterReason]);

    // Paginated missing rows
    const missingTotalPages = Math.ceil(filteredMissingRows.length / missingPageSize);
    const paginatedMissingRows = useMemo(() => {
        const startIdx = (missingPage - 1) * missingPageSize;
        return filteredMissingRows.slice(startIdx, startIdx + missingPageSize);
    }, [filteredMissingRows, missingPage, missingPageSize]);

    // Reset missing page when filter changes
    useEffect(() => {
        setMissingPage(1);
    }, [missingFilterStatus, missingFilterReason]);

    // Group missing rows by failure reason for stats
    const missingReasonStats = useMemo(() => {
        const stats = new Map<string, number>();
        missingRows.forEach((r) => {
            const key = r.failureReason || (r.computedRate != null ? "canCompute" : "unknown");
            stats.set(key, (stats.get(key) ?? 0) + 1);
        });
        return stats;
    }, [missingRows]);

    // Customer summary
    const customerSummary = useMemo((): CustomerSummary[] => {
        const summaryMap = new Map<string, CustomerSummary>();
        filteredRows.forEach((row) => {
            const cid = row.billingCustomerId ?? "unknown";
            const existing = summaryMap.get(cid);
            if (existing) {
                existing.tripCount += 1;
                existing.totalIncome += row.billingEstimateThb ?? 0;
            } else {
                summaryMap.set(cid, {
                    customerId: cid,
                    customerName: customerNameById.get(cid) ?? cid,
                    tripCount: 1,
                    totalIncome: row.billingEstimateThb ?? 0,
                });
            }
        });
        return Array.from(summaryMap.values()).sort((a, b) => b.totalIncome - a.totalIncome);
    }, [filteredRows, customerNameById]);

    // Export to Excel
    const exportToExcel = () => {
        const exportData = filteredRows.map((row) => ({
            [t("accounting.income.table.tripId")]: row.spxTripId || row.id,
            [t("accounting.income.table.customerName")]: row.billingCustomerId
                ? customerNameById.get(row.billingCustomerId) ?? row.billingCustomerId
                : "",
            [t("accounting.income.export.originCode")]: row.billingLookupHubId ?? "",
            [t("accounting.income.export.originName")]: row.billingLookupHubId
                ? resolveHubName(row.billingLookupHubId, hubNameMap)
                : "",
            [t("accounting.income.export.destinationCode")]: row.billingLookupDestination ?? "",
            [t("accounting.income.export.destinationName")]: row.billingLookupDestination
                ? getDestinationDisplayName(row.billingLookupDestination, hubNameMap)
                : "",
            [t("accounting.income.table.baseRate")]: row.billingBaseRateThb ?? 0,
            [t("accounting.income.table.ruleMultiplier")]: row.billingRateMultiplier ?? 1,
            [t("accounting.income.table.addPerTrip")]: row.billingAddThbPerTrip ?? 0,
            [t("accounting.income.table.finalRate")]: row.billingEstimateThb ?? 0,
            [t("accounting.income.table.deliveredAt")]: row.deliveredTimestamp
                ? format(row.deliveredTimestamp, "dd/MM/yyyy HH:mm")
                : "",
        }));

        const ws = XLSX.utils.json_to_sheet(exportData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Income");

        // Add summary sheet
        const summaryData = customerSummary.map((s) => ({
            [t("accounting.income.summary.customer")]: s.customerName,
            [t("accounting.income.stats.tripCount")]: s.tripCount,
            [t("accounting.income.stats.totalIncome")]: s.totalIncome,
        }));
        const wsSummary = XLSX.utils.json_to_sheet(summaryData);
        XLSX.utils.book_append_sheet(wb, wsSummary, "Summary");

        const dateStr = format(new Date(), "yyyyMMdd_HHmmss");
        XLSX.writeFile(wb, `income_report_${dateStr}.xlsx`);
    };

    // Export missing billing to Excel
    const exportMissingToExcel = () => {
        const exportData = filteredMissingRows.map((row) => ({
            [t("accounting.income.table.tripId")]: row.spxTripId || row.id,
            [t("accounting.income.missing.table.customer")]: row.customerName ?? "",
            [t("accounting.income.export.originCode")]: row.lookupHubId ?? "",
            [t("accounting.income.export.originName")]: row.lookupHubId
                ? resolveHubName(row.lookupHubId, hubNameMap)
                : "",
            [t("accounting.income.export.destinationCode")]: row.lookupDestination ?? "",
            [t("accounting.income.export.destinationName")]: row.lookupDestination
                ? getDestinationDisplayName(row.lookupDestination, hubNameMap)
                : "",
            [t("accounting.income.missing.table.vehicleClass")]: row.lookupVehicleClass ?? "",
            [t("accounting.income.missing.table.jobCategory")]: row.jobCategory
                ? t(`accounting.billingDocument.badge.jobCategory${row.jobCategory === "SUPPLEMENTARY" ? "Supplementary" : "Primary"}`)
                : t("accounting.billingDocument.badge.jobCategoryUnknown"),
            [t("accounting.income.table.deliveredAt")]: row.deliveredTimestamp
                ? format(row.deliveredTimestamp, "dd/MM/yyyy HH:mm")
                : "",
            [t("accounting.income.missing.table.computedRate")]: row.computedRate ?? "",
            [t("accounting.income.missing.export.status")]: row.computedRate != null && !row.failureReason
                ? t("accounting.income.backfill.canFix")
                : t("accounting.income.backfill.needRateCard"),
            [t("accounting.income.missing.table.reason")]: row.failureReason ?? (row.computedRate != null ? t("accounting.income.missing.canCompute") : ""),
        }));

        const ws = XLSX.utils.json_to_sheet(exportData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Missing Billing");

        const dateStr = format(new Date(), "yyyyMMdd_HHmmss");
        XLSX.writeFile(wb, `missing_billing_${dateStr}.xlsx`);
    };

    const setQuickRangeThisMonth = () => {
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth(), 1);
        setFilterDateFrom(format(start, "yyyy-MM-dd"));
        setFilterDateTo(format(now, "yyyy-MM-dd"));
    };

    const setQuickRangeLast30 = () => {
        const now = new Date();
        setFilterDateFrom(format(subDays(now, 29), "yyyy-MM-dd"));
        setFilterDateTo(format(now, "yyyy-MM-dd"));
    };

    const resetDateFilters = () => {
        setFilterDateFrom("");
        setFilterDateTo("");
    };

    const copyFilterDatesToBackfill = () => {
        if (filterDateFrom.trim() && filterDateTo.trim()) {
            setBackfillFrom(filterDateFrom.trim());
            setBackfillTo(filterDateTo.trim());
        }
    };

    const runBackfillSnapshots = async () => {
        setBackfillRunning(true);
        setBackfillError(null);
        setBackfillResult(null);
        try {
            const fn = httpsCallable<
                { fromDateStr: string; toDateStr: string; maxScan?: number; maxWrite?: number; forceRecompute?: boolean },
                BackfillBillingResponse
            >(functions, "backfillTripBillingSnapshots");
            const { data } = await fn({
                fromDateStr: backfillFrom.trim(),
                toDateStr: backfillTo.trim(),
                maxScan: 500,
                maxWrite: 200,
                forceRecompute: backfillForce,
            });
            setBackfillResult(data);
            await loadData();
        } catch (err: unknown) {
            const code =
                err && typeof err === "object" && "code" in err ? String((err as { code: string }).code) : "";
            const msg =
                err && typeof err === "object" && "message" in err
                    ? String((err as { message?: string }).message ?? "")
                    : "";
            const trimmed = msg.trim();
            setBackfillError(
                code === "functions/permission-denied"
                    ? t("accounting.income.backfill.denied")
                    : trimmed || t("accounting.income.backfill.error")
            );
        } finally {
            setBackfillRunning(false);
        }
    };

    const runBackfillForComputable = async () => {
        if (computableMissingRows.length === 0) return;
        setBackfillRunning(true);
        setBackfillError(null);
        setBackfillResult(null);
        
        const fn = httpsCallable<
            { tripId: string },
            { ok: boolean; skipped?: boolean; billingEstimateThb?: number; error?: string }
        >(functions, "computeTripBillingSnapshot");

        let written = 0;
        let skipped = 0;
        let failed = 0;
        const failures: { tripId: string; error?: string }[] = [];

        for (const row of computableMissingRows) {
            try {
                const { data } = await fn({ tripId: row.id });
                if (data.ok && !data.skipped && data.billingEstimateThb != null) {
                    written++;
                } else if (data.skipped) {
                    skipped++;
                } else {
                    failed++;
                    if (failures.length < 25) {
                        failures.push({ tripId: row.id, error: data.error });
                    }
                }
            } catch (err: unknown) {
                failed++;
                const msg = err && typeof err === "object" && "message" in err
                    ? String((err as { message?: string }).message ?? "")
                    : "Unknown error";
                if (failures.length < 25) {
                    failures.push({ tripId: row.id, error: msg });
                }
            }
        }

        setBackfillResult({
            scanned: computableMissingRows.length,
            eligible: computableMissingRows.length,
            written,
            skipped,
            failed,
            failures,
            capped: false,
        });
        setBackfillRunning(false);
        await loadData();
    };

    if (loading) {
        return (
            <div className="flex h-64 items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-primary" />
            </div>
        );
    }

    return (
        <PagePermissionGuard capability={CAPABILITIES.accounting_view_income}>
            <div className="container mx-auto p-6 space-y-6 max-w-[1600px]">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                    <h1 className="text-3xl font-bold tracking-tight">{t("accounting.income.title")}</h1>
                    <p className="text-muted-foreground mt-1">{t("accounting.income.subtitle")}</p>
                </div>
                <div className="flex gap-2">
                    <Button
                        variant="outline"
                        onClick={exportToExcel}
                        disabled={filteredRows.length === 0}
                    >
                        <Download className="h-4 w-4 mr-2" />
                        {t("accounting.income.export")}
                    </Button>
                    <Button variant="outline" onClick={() => {
                        clearHubCache();
                        void loadData();
                    }}>
                        <RefreshCw className="h-4 w-4 mr-2" />
                        {t("common.refresh")}
                    </Button>
                </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <Card>
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                        <CardTitle className="text-sm font-medium">{t("accounting.income.stats.totalIncome")}</CardTitle>
                        <DollarSign className="h-4 w-4 text-muted-foreground" />
                    </CardHeader>
                    <CardContent>
                        <div className="text-2xl font-bold">฿{Math.round(totalIncome).toLocaleString()}</div>
                    </CardContent>
                </Card>
                <Card>
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                        <CardTitle className="text-sm font-medium">{t("accounting.income.stats.tripCount")}</CardTitle>
                        <Hash className="h-4 w-4 text-muted-foreground" />
                    </CardHeader>
                    <CardContent>
                        <div className="text-2xl font-bold">{filteredRows.length.toLocaleString()}</div>
                    </CardContent>
                </Card>
                <Card>
                    <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                        <CardTitle className="text-sm font-medium">{t("accounting.income.stats.avgIncome")}</CardTitle>
                        <TrendingUp className="h-4 w-4 text-muted-foreground" />
                    </CardHeader>
                    <CardContent>
                        <div className="text-2xl font-bold">฿{Math.round(avgIncome).toLocaleString()}</div>
                    </CardContent>
                </Card>
            </div>

            {/* Customer Summary */}
            {customerSummary.length > 0 && (
                <Card>
                    <CardHeader className="pb-3">
                        <div className="flex items-center justify-between">
                            <CardTitle className="text-base">{t("accounting.income.summary.title")}</CardTitle>
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setShowSummary(!showSummary)}
                            >
                                {showSummary ? t("common.hide") : t("common.show")}
                            </Button>
                        </div>
                    </CardHeader>
                    {showSummary && (
                        <CardContent>
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>{t("accounting.income.summary.customer")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.summary.trips")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.summary.total")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.summary.percent")}</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {customerSummary.map((s) => (
                                        <TableRow key={s.customerId}>
                                            <TableCell className="font-medium">{s.customerName}</TableCell>
                                            <TableCell className="text-right">{s.tripCount.toLocaleString()}</TableCell>
                                            <TableCell className="text-right font-semibold">
                                                ฿{Math.round(s.totalIncome).toLocaleString()}
                                            </TableCell>
                                            <TableCell className="text-right text-muted-foreground">
                                                {totalIncome > 0
                                                    ? `${((s.totalIncome / totalIncome) * 100).toFixed(1)}%`
                                                    : "—"}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </CardContent>
                    )}
                </Card>
            )}

            {isAdmin && (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-base flex items-center gap-2">
                            <Wand2 className="h-4 w-4" />
                            {t("accounting.income.backfill.title")}
                        </CardTitle>
                        <p className="text-sm text-muted-foreground font-normal">
                            {t("accounting.income.backfill.subtitle")}
                        </p>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        {/* Quick stats about missing billing */}
                        {missingRows.length > 0 && (
                            <div className="flex flex-wrap gap-4 p-3 rounded-md bg-muted/50 text-sm">
                                <div>
                                    <span className="text-muted-foreground">{t("accounting.income.backfill.missingTotal")}:</span>{" "}
                                    <span className="font-semibold">{missingRows.length}</span>
                                </div>
                                <div>
                                    <span className="text-green-600 dark:text-green-400">
                                        {t("accounting.income.backfill.canFix")}:
                                    </span>{" "}
                                    <span className="font-semibold text-green-600 dark:text-green-400">
                                        {computableMissingRows.length}
                                    </span>
                                </div>
                                <div>
                                    <span className="text-destructive">
                                        {t("accounting.income.backfill.needRateCard")}:
                                    </span>{" "}
                                    <span className="font-semibold text-destructive">
                                        {uncomputableMissingRows.length}
                                    </span>
                                </div>
                                {computableMissingRows.length > 0 && (
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="default"
                                        disabled={backfillRunning}
                                        onClick={() => void runBackfillForComputable()}
                                        className="ml-auto"
                                    >
                                        {backfillRunning ? (
                                            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                                        ) : (
                                            <Wand2 className="h-4 w-4 mr-2" />
                                        )}
                                        {t("accounting.income.backfill.fixComputable", { count: computableMissingRows.length })}
                                    </Button>
                                )}
                            </div>
                        )}

                        <div className="flex flex-wrap gap-4 items-end">
                            <div className="flex flex-col gap-1.5">
                                <Label>{t("accounting.income.backfill.range")}</Label>
                                <DateOnlyRangePicker
                                    from={backfillFrom}
                                    to={backfillTo}
                                    onChange={(from, to) => {
                                        setBackfillFrom(from);
                                        setBackfillTo(to);
                                    }}
                                    locale={dateLocale}
                                    className="w-[230px]"
                                />
                            </div>
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={copyFilterDatesToBackfill}
                                disabled={!filterDateFrom.trim() || !filterDateTo.trim()}
                            >
                                {t("accounting.income.backfill.useFilterDates")}
                            </Button>
                            <Button
                                type="button"
                                variant="secondary"
                                disabled={backfillRunning}
                                onClick={() => void runBackfillSnapshots()}
                            >
                                {backfillRunning ? (
                                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                                ) : (
                                    <Wand2 className="h-4 w-4 mr-2" />
                                )}
                                {t("accounting.income.backfill.runByDate")}
                            </Button>
                        </div>
                        <div className="flex items-center gap-2">
                            <Checkbox
                                id="backfillForce"
                                checked={backfillForce}
                                onCheckedChange={(v) => setBackfillForce(v === true)}
                            />
                            <Label htmlFor="backfillForce" className="text-sm font-normal cursor-pointer">
                                {t("accounting.income.backfill.forceRecompute")}
                            </Label>
                        </div>
                        <p className="text-xs text-muted-foreground">{t("accounting.income.backfill.limitsHint")}</p>
                        {backfillError && <p className="text-sm text-destructive">{backfillError}</p>}
                        {backfillResult && (
                            <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm space-y-1">
                                <p>
                                    {t("accounting.income.backfill.resultSummary", {
                                        scanned: backfillResult.scanned,
                                        eligible: backfillResult.eligible,
                                        written: backfillResult.written,
                                        skipped: backfillResult.skipped,
                                        failed: backfillResult.failed,
                                    })}
                                </p>
                                {backfillResult.capped && (
                                    <p className="text-amber-600 dark:text-amber-500">
                                        {t("accounting.income.backfill.cappedHint")}
                                    </p>
                                )}
                                {backfillResult.failures.length > 0 && (
                                    <ul className="list-disc pl-5 text-xs text-muted-foreground max-h-32 overflow-y-auto">
                                        {backfillResult.failures.map((f) => (
                                            <li key={f.tripId}>
                                                {f.tripId}
                                                {f.error ? ` — ${f.error}` : ""}
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </div>
                        )}
                    </CardContent>
                </Card>
            )}

            <Card>
                <CardContent className="pt-6 space-y-4">
                    <Tabs value={activeTab} onValueChange={setActiveTab}>
                        <TabsList>
                            <TabsTrigger value="with-billing" className="gap-2">
                                {t("accounting.income.tabs.withBilling")}
                                <Badge variant="secondary" className="ml-1">
                                    {filteredRows.length}
                                </Badge>
                            </TabsTrigger>
                            <TabsTrigger value="missing-billing" className="gap-2">
                                <AlertTriangle className="h-4 w-4 text-amber-500" />
                                {t("accounting.income.tabs.missingBilling")}
                                <Badge variant="destructive" className="ml-1">
                                    {missingRows.length}
                                </Badge>
                            </TabsTrigger>
                        </TabsList>

                        <div className="rounded-lg border p-4 flex flex-wrap gap-4 items-end mt-4">
                            <div className="flex flex-col gap-1.5 min-w-[200px]">
                                <Label>{t("accounting.income.filter.customer")}</Label>
                                <Select value={filterCustomerId} onValueChange={setFilterCustomerId}>
                                    <SelectTrigger>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="all">{t("accounting.filter.all")}</SelectItem>
                                        {customers.map((c) => (
                                            <SelectItem key={c.id} value={c.id}>
                                                {c.code} — {c.name}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="flex flex-col gap-1.5 min-w-[180px]">
                                <Label>{t("accounting.income.filter.recordType")}</Label>
                                <Select value={filterRecordType} onValueChange={(v) => setFilterRecordType(v as "all" | IncomeRecordType)}>
                                    <SelectTrigger>
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="all">{t("accounting.filter.all")}</SelectItem>
                                        <SelectItem value="trip">{t("accounting.income.recordType.trip")}</SelectItem>
                                        <SelectItem value="multi_drop">{t("accounting.income.recordType.multiDrop")}</SelectItem>
                                        <SelectItem value="standby">{t("accounting.income.recordType.standby")}</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <Label>{t("accounting.income.filter.origin")}</Label>
                                <PlaceFilterCombobox
                                    kind="origin"
                                    options={originFilterOptions}
                                    value={filterOrigin}
                                    onChange={setFilterOrigin}
                                    keyPrefix="driverMonitor.filter"
                                    className="w-[220px]"
                                />
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <Label>{t("accounting.income.filter.destination")}</Label>
                                <PlaceFilterCombobox
                                    kind="destination"
                                    options={destinationFilterOptions}
                                    value={filterDestination}
                                    onChange={setFilterDestination}
                                    keyPrefix="driverMonitor.filter"
                                    className="w-[220px]"
                                />
                            </div>
                            <div className="flex flex-col gap-1.5">
                                <Label>{t("accounting.income.filter.deliveredRange")}</Label>
                                <DateOnlyRangePicker
                                    from={filterDateFrom}
                                    to={filterDateTo}
                                    onChange={(from, to) => {
                                        setFilterDateFrom(from);
                                        setFilterDateTo(to);
                                    }}
                                    locale={dateLocale}
                                    className="w-[230px]"
                                />
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <Button type="button" variant="secondary" size="sm" onClick={setQuickRangeThisMonth}>
                                    {t("accounting.filter.thisMonth")}
                                </Button>
                                <Button type="button" variant="secondary" size="sm" onClick={setQuickRangeLast30}>
                                    {t("accounting.filter.last30Days")}
                                </Button>
                                <Button type="button" variant="outline" size="sm" onClick={resetDateFilters}>
                                    {t("accounting.filter.reset")}
                                </Button>
                            </div>
                        </div>

                        <TabsContent value="with-billing" className="mt-4 space-y-4">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>{t("accounting.income.table.tripId")}</TableHead>
                                        <TableHead>{t("accounting.income.table.customerName")}</TableHead>
                                        <TableHead>{t("accounting.income.table.origin")}</TableHead>
                                        <TableHead>{t("accounting.income.table.destination")}</TableHead>
                                        <TableHead>{t("accounting.income.table.truckType")}</TableHead>
                                        <TableHead>{t("accounting.income.table.jobCategory")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.table.baseRate")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.table.ruleMultiplier")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.table.addPerTrip")}</TableHead>
                                        <TableHead className="text-right">{t("accounting.income.table.finalRate")}</TableHead>
                                        <TableHead>{t("accounting.income.table.deliveredAt")}</TableHead>
                                        <TableHead>{t("accounting.income.table.planDate")}</TableHead>
                                        <TableHead>{t("accounting.income.table.rateImportId")}</TableHead>
                                        <TableHead>{t("accounting.income.table.fuelRuleRef")}</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {paginatedRows.map((row) => (
                                        <TableRow key={row.id}>
                                            <TableCell className="font-mono text-xs">
                                                <div className="flex flex-col gap-1">
                                                    <span>{row.spxTripId || row.id.slice(0, 10) + "…"}</span>
                                                    {row.recordType === "standby" && (
                                                        <Badge variant="outline" className="text-[10px] py-0 px-1 w-fit bg-orange-50 text-orange-700 border-orange-300 dark:bg-orange-950/30 dark:text-orange-400">
                                                            STANDBY
                                                        </Badge>
                                                    )}
                                                    {row.recordType === "multi_drop" && (
                                                        <Badge variant="outline" className="text-[10px] py-0 px-1 w-fit bg-blue-50 text-blue-700 border-blue-300 dark:bg-blue-950/30 dark:text-blue-400">
                                                            MULTI-DROP
                                                        </Badge>
                                                    )}
                                                </div>
                                            </TableCell>
                                            <TableCell>
                                                {row.billingCustomerId
                                                    ? customerNameById.get(row.billingCustomerId) ?? row.billingCustomerId
                                                    : "—"}
                                            </TableCell>
                                            <TableCell className="text-sm">
                                                {row.billingLookupHubId
                                                    ? resolveHubName(row.billingLookupHubId, hubNameMap)
                                                    : "—"}
                                            </TableCell>
                                            <TableCell className="text-sm">
                                                {row.billingLookupDestination
                                                    ? getDestinationDisplayName(row.billingLookupDestination, hubNameMap)
                                                    : "—"}
                                            </TableCell>
                                            <TableCell className="text-sm">
                                                {row.truckType || "—"}
                                            </TableCell>
                                            <TableCell className="text-sm">
                                                {row.recordType === "standby" ? (
                                                    // A standby event is not a หลัก/เสริม job — flagging it
                                                    // "ตรวจสอบ" would be a false alarm on every standby row.
                                                    <span className="text-muted-foreground">—</span>
                                                ) : row.jobCategory === "SUPPLEMENTARY" ? (
                                                    <Badge variant="outline" className="text-[10px] py-0 px-1 bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/30 dark:text-amber-400">
                                                        {t("accounting.billingDocument.badge.jobCategorySupplementary")}
                                                    </Badge>
                                                ) : row.jobCategory === "PRIMARY" ? (
                                                    <Badge variant="outline" className="text-[10px] py-0 px-1 bg-slate-50 text-slate-700 border-slate-300 dark:bg-slate-900/30 dark:text-slate-300">
                                                        {t("accounting.billingDocument.badge.jobCategoryPrimary")}
                                                    </Badge>
                                                ) : (
                                                    <Badge variant="outline" className="text-[10px] py-0 px-1 bg-red-50 text-red-700 border-red-300 dark:bg-red-950/30 dark:text-red-400">
                                                        {t("accounting.billingDocument.badge.jobCategoryUnknown")}
                                                    </Badge>
                                                )}
                                            </TableCell>
                                            <TableCell className="text-right">
                                                {row.billingBaseRateThb != null
                                                    ? `฿${row.billingBaseRateThb.toLocaleString()}`
                                                    : "-"}
                                            </TableCell>
                                            <TableCell className="text-right font-mono text-xs">
                                                {row.billingRateMultiplier != null ? `*${row.billingRateMultiplier.toFixed(2)}` : "—"}
                                            </TableCell>
                                            <TableCell className="text-right text-xs">
                                                {row.billingAddThbPerTrip != null
                                                    ? `฿${row.billingAddThbPerTrip.toLocaleString()}`
                                                    : "—"}
                                            </TableCell>
                                            <TableCell className="text-right font-semibold">
                                                {row.billingEstimateThb != null
                                                    ? `฿${row.billingEstimateThb.toLocaleString()}`
                                                    : "-"}
                                            </TableCell>
                                            <TableCell>
                                                {editingDeliveredId === row.id ? (
                                                    <div className="flex items-center gap-1">
                                                        <Input
                                                            type="datetime-local"
                                                            className="h-7 text-xs w-44"
                                                            value={editingDeliveredValue}
                                                            onChange={(e) => setEditingDeliveredValue(e.target.value)}
                                                        />
                                                        <Button size="sm" className="h-7 px-2 text-xs" disabled={savingDeliveredId === row.id} onClick={() => handleSaveDeliveredDate(row.id)}>
                                                            {savingDeliveredId === row.id ? <Loader2 className="h-3 w-3 animate-spin" /> : "บันทึก"}
                                                        </Button>
                                                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditingDeliveredId(null)}>ยกเลิก</Button>
                                                    </div>
                                                ) : row.deliveredTimestamp ? (
                                                    format(row.deliveredTimestamp, "dd/MM/yyyy HH:mm")
                                                ) : (
                                                    <div className="flex items-center gap-1">
                                                        <span className="text-muted-foreground">-</span>
                                                        {isAdmin && (
                                                            <Button size="sm" variant="ghost" className="h-6 px-1" onClick={() => { setEditingDeliveredId(row.id); setEditingDeliveredValue(""); }}>
                                                                <Pencil className="h-3 w-3" />
                                                            </Button>
                                                        )}
                                                    </div>
                                                )}
                                            </TableCell>
                                            <TableCell>
                                                {editingPlanId === row.id ? (
                                                    <div className="flex items-center gap-1">
                                                        <Input
                                                            type="date"
                                                            className="h-7 text-xs w-36"
                                                            value={editingPlanValue}
                                                            onChange={(e) => setEditingPlanValue(e.target.value)}
                                                        />
                                                        <Button size="sm" className="h-7 px-2 text-xs" disabled={savingPlanId === row.id} onClick={() => handleSavePlanDate(row.id, row.taskId)}>
                                                            {savingPlanId === row.id ? <Loader2 className="h-3 w-3 animate-spin" /> : t("accounting.income.planDate.save", "บันทึก")}
                                                        </Button>
                                                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditingPlanId(null)}>{t("accounting.income.planDate.cancel", "ยกเลิก")}</Button>
                                                    </div>
                                                ) : (
                                                    <div className="flex items-center gap-1">
                                                        <span className={row.billingDate ? "" : "text-muted-foreground"}>
                                                            {row.billingDate ? format(row.billingDate, "dd/MM/yyyy") : "-"}
                                                        </span>
                                                        {isAdmin && row.recordType !== "standby" && (
                                                            <Button size="sm" variant="ghost" className="h-6 px-1" onClick={() => {
                                                                setEditingPlanId(row.id);
                                                                setEditingPlanValue(row.billingDate ? format(row.billingDate, "yyyy-MM-dd") : (row.deliveredTimestamp ? format(row.deliveredTimestamp, "yyyy-MM-dd") : ""));
                                                            }}>
                                                                <Pencil className="h-3 w-3" />
                                                            </Button>
                                                        )}
                                                    </div>
                                                )}
                                            </TableCell>
                                            <TableCell className="font-mono text-xs">
                                                {row.billingRateImportId || "-"}
                                            </TableCell>
                                            <TableCell className="text-xs max-w-[140px] truncate">
                                                {row.billingFuelAdjustmentId
                                                    ? `${row.billingFuelAdjustmentId.slice(0, 8)}…`
                                                    : "—"}
                                                {row.billingEffectiveFromDateStr
                                                    ? ` · ${row.billingEffectiveFromDateStr}`
                                                    : ""}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                    {filteredRows.length === 0 && (
                                        <TableRow>
                                            <TableCell colSpan={14} className="h-24 text-center text-muted-foreground">
                                                {t("accounting.income.noRecords")}
                                            </TableCell>
                                        </TableRow>
                                    )}
                                </TableBody>
                            </Table>

                            {/* Pagination */}
                            {filteredRows.length > 0 && (
                                <div className="flex items-center justify-between border-t pt-4">
                                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                        <span>{t("accounting.income.pagination.showing")}</span>
                                        <Select
                                            value={String(pageSize)}
                                            onValueChange={(v) => {
                                                setPageSize(Number(v));
                                                setCurrentPage(1);
                                            }}
                                        >
                                            <SelectTrigger className="w-[70px] h-8">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="10">10</SelectItem>
                                                <SelectItem value="25">25</SelectItem>
                                                <SelectItem value="50">50</SelectItem>
                                                <SelectItem value="100">100</SelectItem>
                                            </SelectContent>
                                        </Select>
                                        <span>
                                            {t("accounting.income.pagination.of", {
                                                total: filteredRows.length.toLocaleString(),
                                            })}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm text-muted-foreground">
                                            {t("accounting.income.pagination.page", {
                                                current: currentPage,
                                                total: totalPages,
                                            })}
                                        </span>
                                        <Button
                                            variant="outline"
                                            size="icon"
                                            className="h-8 w-8"
                                            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                                            disabled={currentPage <= 1}
                                        >
                                            <ChevronLeft className="h-4 w-4" />
                                        </Button>
                                        <Button
                                            variant="outline"
                                            size="icon"
                                            className="h-8 w-8"
                                            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                                            disabled={currentPage >= totalPages}
                                        >
                                            <ChevronRight className="h-4 w-4" />
                                        </Button>
                                    </div>
                                </div>
                            )}
                        </TabsContent>

                        <TabsContent value="missing-billing" className="mt-4 space-y-4">
                            {/* Info banner */}
                            <div className="rounded-md border-l-4 border-amber-500 bg-amber-500/10 p-3">
                                <p className="text-sm text-amber-700 dark:text-amber-400">
                                    {t("accounting.income.missing.description")}
                                </p>
                            </div>

                            {/* Filters and actions */}
                            <div className="flex flex-wrap items-center gap-4">
                                <div className="flex items-center gap-2">
                                    <Label className="text-sm">{t("accounting.income.missing.filterStatus")}:</Label>
                                    <Select
                                        value={missingFilterStatus}
                                        onValueChange={(v) => setMissingFilterStatus(v as "all" | "canFix" | "needRateCard")}
                                    >
                                        <SelectTrigger className="w-[180px] h-8">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="all">
                                                {t("accounting.filter.all")} ({missingRows.length})
                                            </SelectItem>
                                            <SelectItem value="canFix">
                                                <span className="text-green-600 dark:text-green-400">
                                                    {t("accounting.income.backfill.canFix")} ({computableMissingRows.length})
                                                </span>
                                            </SelectItem>
                                            <SelectItem value="needRateCard">
                                                <span className="text-destructive">
                                                    {t("accounting.income.backfill.needRateCard")} ({uncomputableMissingRows.length})
                                                </span>
                                            </SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="flex items-center gap-2">
                                    <Label className="text-sm">{t("accounting.income.missing.filterReason")}:</Label>
                                    <Select
                                        value={missingFilterReason}
                                        onValueChange={setMissingFilterReason}
                                    >
                                        <SelectTrigger className="w-[280px] h-8">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="all">
                                                {t("accounting.filter.all")}
                                            </SelectItem>
                                            {missingReasons.map((reason) => (
                                                <SelectItem key={reason} value={reason}>
                                                    {reason === "canCompute"
                                                        ? t("accounting.income.missing.canCompute")
                                                        : reason}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={exportMissingToExcel}
                                    disabled={filteredMissingRows.length === 0}
                                >
                                    <Download className="h-4 w-4 mr-2" />
                                    {t("accounting.income.export")}
                                </Button>
                            </div>

                            {/* Stats summary */}
                            {missingRows.length > 0 && (
                                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                                    <div className="rounded-md border p-3">
                                        <div className="text-xs text-muted-foreground">{t("accounting.income.backfill.missingTotal")}</div>
                                        <div className="text-lg font-semibold">{missingRows.length}</div>
                                    </div>
                                    <div className="rounded-md border p-3 border-green-500/30 bg-green-500/5">
                                        <div className="text-xs text-green-600 dark:text-green-400">{t("accounting.income.backfill.canFix")}</div>
                                        <div className="text-lg font-semibold text-green-600 dark:text-green-400">{computableMissingRows.length}</div>
                                    </div>
                                    <div className="rounded-md border p-3 border-destructive/30 bg-destructive/5">
                                        <div className="text-xs text-destructive">{t("accounting.income.backfill.needRateCard")}</div>
                                        <div className="text-lg font-semibold text-destructive">{uncomputableMissingRows.length}</div>
                                    </div>
                                    <div className="rounded-md border p-3">
                                        <div className="text-xs text-muted-foreground">{t("accounting.income.missing.estimatedValue")}</div>
                                        <div className="text-lg font-semibold">
                                            ฿{computableMissingRows.reduce((sum, r) => sum + (r.computedRate ?? 0), 0).toLocaleString()}
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* Table */}
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>{t("accounting.income.table.tripId")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.customer")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.lookupHub")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.lookupDestination")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.vehicleClass")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.jobCategory")}</TableHead>
                                        <TableHead>{t("accounting.income.table.deliveredAt")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.computedRate")}</TableHead>
                                        <TableHead>{t("accounting.income.missing.table.reason")}</TableHead>
                                        <TableHead className="w-12">{t("common.actions")}</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {paginatedMissingRows.map((row) => (
                                        <TableRow key={row.id}>
                                            <TableCell className="font-mono text-xs">{row.spxTripId || row.id}</TableCell>
                                            <TableCell className="text-sm">{row.customerName ?? "—"}</TableCell>
                                            <TableCell className="text-sm">
                                                {row.lookupHubId
                                                    ? resolveHubName(row.lookupHubId, hubNameMap)
                                                    : "—"}
                                            </TableCell>
                                            <TableCell className="text-sm">
                                                {row.lookupDestination
                                                    ? getDestinationDisplayName(row.lookupDestination, hubNameMap)
                                                    : "—"}
                                            </TableCell>
                                            <TableCell className="font-mono text-xs">{row.lookupVehicleClass || "—"}</TableCell>
                                            <TableCell>
                                                {row.jobCategory === "SUPPLEMENTARY" ? (
                                                    <Badge variant="outline" className="text-[10px] py-0 px-1 bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/30 dark:text-amber-400">
                                                        {t("accounting.billingDocument.badge.jobCategorySupplementary")}
                                                    </Badge>
                                                ) : row.jobCategory === "PRIMARY" ? (
                                                    <Badge variant="outline" className="text-[10px] py-0 px-1 bg-slate-50 text-slate-700 border-slate-300 dark:bg-slate-900/30 dark:text-slate-300">
                                                        {t("accounting.billingDocument.badge.jobCategoryPrimary")}
                                                    </Badge>
                                                ) : (
                                                    <Badge variant="outline" className="text-[10px] py-0 px-1 bg-red-50 text-red-700 border-red-300 dark:bg-red-950/30 dark:text-red-400">
                                                        {t("accounting.billingDocument.badge.jobCategoryUnknown")}
                                                    </Badge>
                                                )}
                                            </TableCell>
                                            <TableCell>
                                                {row.deliveredTimestamp
                                                    ? format(row.deliveredTimestamp, "dd/MM/yyyy HH:mm")
                                                    : "-"}
                                            </TableCell>
                                            <TableCell className="text-right font-semibold">
                                                {row.computedRate != null ? (
                                                    <span className="text-green-600 dark:text-green-400">
                                                        ฿{row.computedRate.toLocaleString()}
                                                    </span>
                                                ) : (
                                                    "—"
                                                )}
                                            </TableCell>
                                            <TableCell className="text-xs max-w-[250px]">
                                                {row.failureReason ? (
                                                    <span className="text-destructive">{row.failureReason}</span>
                                                ) : row.computedRate != null ? (
                                                    <span className="text-green-600 dark:text-green-400">
                                                        {t("accounting.income.missing.canCompute")}
                                                    </span>
                                                ) : (
                                                    "—"
                                                )}
                                            </TableCell>
                                            <TableCell>
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    className="h-8 w-8 p-0"
                                                    onClick={() => setEditBillingRow(row)}
                                                    title={t("accounting.income.editBilling.action") || "Edit billing"}
                                                >
                                                    <Pencil className="h-4 w-4" />
                                                </Button>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                    {filteredMissingRows.length === 0 && (
                                        <TableRow>
                                            <TableCell colSpan={9} className="h-24 text-center text-muted-foreground">
                                                {t("accounting.income.missing.noMissing")}
                                            </TableCell>
                                        </TableRow>
                                    )}
                                </TableBody>
                            </Table>

                            {/* Pagination */}
                            {filteredMissingRows.length > 0 && (
                                <div className="flex items-center justify-between border-t pt-4">
                                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                        <span>{t("accounting.income.pagination.showing")}</span>
                                        <Select
                                            value={String(missingPageSize)}
                                            onValueChange={(v) => {
                                                setMissingPageSize(Number(v));
                                                setMissingPage(1);
                                            }}
                                        >
                                            <SelectTrigger className="w-[70px] h-8">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="10">10</SelectItem>
                                                <SelectItem value="25">25</SelectItem>
                                                <SelectItem value="50">50</SelectItem>
                                                <SelectItem value="100">100</SelectItem>
                                            </SelectContent>
                                        </Select>
                                        <span>
                                            {t("accounting.income.pagination.of", {
                                                total: filteredMissingRows.length.toLocaleString(),
                                            })}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm text-muted-foreground">
                                            {t("accounting.income.pagination.page", {
                                                current: missingPage,
                                                total: missingTotalPages,
                                            })}
                                        </span>
                                        <Button
                                            variant="outline"
                                            size="icon"
                                            className="h-8 w-8"
                                            onClick={() => setMissingPage((p) => Math.max(1, p - 1))}
                                            disabled={missingPage <= 1}
                                        >
                                            <ChevronLeft className="h-4 w-4" />
                                        </Button>
                                        <Button
                                            variant="outline"
                                            size="icon"
                                            className="h-8 w-8"
                                            onClick={() => setMissingPage((p) => Math.min(missingTotalPages, p + 1))}
                                            disabled={missingPage >= missingTotalPages}
                                        >
                                            <ChevronRight className="h-4 w-4" />
                                        </Button>
                                    </div>
                                </div>
                            )}
                        </TabsContent>
                    </Tabs>

                    {/* Edit Billing Dialog */}
                    {editBillingRow && (
                        <EditBillingDialog
                            open={editBillingRow !== null}
                            onOpenChange={(open) => {
                                if (!open) setEditBillingRow(null);
                            }}
                            row={editBillingRow}
                            hubNameMap={hubNameMap}
                            onSaved={(tripId) => {
                                setMissingRows((prev) => prev.filter((r) => r.id !== tripId));
                                setEditBillingRow(null);
                            }}
                        />
                    )}
                </CardContent>
            </Card>
            </div>
        </PagePermissionGuard>
    );
}
