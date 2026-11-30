/**
 * Loads a range of P&L months from Go and maps it to `PnlInputs` (spec §4.1): `GET /v1/pnl/sources?from&to`
 * (`internal/pnl/sources.go`, `accounting:view_pnl`) returns in one response what main's Firestore loader read from
 * twelve collections — the trips and standby events with their tasks and prices, the helper tasks, trucks, distances,
 * fuel and other expenses, maintenance, the renewal ledger and the P&L settings — under the caller's RLS reach.
 * Instants arrive as ISO strings and become Dates here, so `lib/pnlCompute.ts` stays pure. Read-only.
 *
 * Driver identity is one key per driver on Go (`drivers.id` everywhere), so `driverIdentity` is empty: the helper
 * code falls back to the id itself.
 */
import { queryOptions } from "@tanstack/react-query";
import { goFetch } from "@/lib/goFetch";
import { QUERY_POLICY, queryKeys } from "@/lib/queryKeys";
import { toMonthKey } from "@/lib/pnl/settings";
import type {
    PnlDistanceRow,
    PnlFuelRowInput,
    PnlHelperTaskInput,
    PnlInputs,
    PnlJobCategory,
    PnlMaintenanceInput,
    PnlOtherExpenseInput,
    PnlRenewalInput,
    PnlRoute,
    PnlStandbyInput,
    PnlTripInput,
    PnlTruckInput,
} from "@/lib/pnlCompute";
import { toPnlFixedCostVersion, toPnlRateRow, type PnlFixedCostDTO, type PnlRateDTO } from "./pnlSettings";

export const PNL_SOURCES_PATH = "/v1/pnl/sources";

type Iso = string;

interface RouteDTO {
    originCode?: string;
    destinationCodes: string[];
}

interface TripDTO extends RouteDTO {
    id: string;
    status: string;
    truckId?: string;
    driverId?: string;
    driverName?: string;
    customerId?: string;
    customerName?: string;
    revenueThb?: number;
    checkInAt?: Iso;
    deliveredAt?: Iso;
    isMultiDrop: boolean;
    vehicleClass?: string;
    jobCategory?: PnlJobCategory;
    hasTask: boolean;
    helperDriverIds: string[];
    taskDate?: Iso;
}

interface StandbyDTO {
    id: string;
    status: string;
    truckId?: string;
    driverId?: string;
    driverName?: string;
    customerId?: string;
    customerName?: string;
    revenueThb?: number;
    startedAt?: Iso;
    endedAt?: Iso;
    createdAt: Iso;
    taskRoute: RouteDTO | null;
    helperDriverIds: string[];
    taskCheckInAt?: Iso;
    taskDate?: Iso;
}

interface ExpenseDTO {
    id: string;
    truckId?: string;
    plate?: string;
    date: Iso;
    amount: number;
    status: string;
    volumeLiters?: number;
    odometer?: number;
    category?: string;
}

interface MaintenanceDTO extends Omit<PnlMaintenanceInput, "checkOutAt"> {
    checkOutAt?: Iso;
}

/** The data of `GET /v1/pnl/sources` (internal/pnl `Sources`). */
export interface PnlSourcesDTO {
    trips: TripDTO[];
    standbys: StandbyDTO[];
    helperTasks: Array<Omit<PnlHelperTaskInput, "checkInAt" | "date"> & { checkInAt?: Iso; date: Iso }>;
    trucks: PnlTruckInput[];
    distances: PnlDistanceRow[];
    fuelRows: ExpenseDTO[];
    otherExpenses: ExpenseDTO[];
    maintenance: MaintenanceDTO[];
    renewals: PnlRenewalInput[];
    rates: PnlRateDTO[];
    fixedCosts: PnlFixedCostDTO[];
    planBasisCustomerIds: string[];
    hubLabels: Record<string, string>;
}

export interface PnlMonthSources {
    inputs: Omit<PnlInputs, "now">;
    /** Upper-cased hub/SOC code → display label (Thai first). */
    hubLabels: Record<string, string>;
    /** All trucks in reach (own + carriers') for filters. */
    trucks: PnlTruckInput[];
}

const at = (v: Iso | undefined): Date | undefined => (v ? new Date(v) : undefined);

function route(r: RouteDTO | null): PnlRoute | null {
    return r ? { originCode: r.originCode, destinationCodes: r.destinationCodes ?? [] } : null;
}

/** Maps the Go payload onto the compute's inputs; `month` is the month the inputs are set to (the year view resets it). */
export function toPnlMonthSources(d: PnlSourcesDTO, year: number, month: number): PnlMonthSources {
    const trips: PnlTripInput[] = d.trips.map((t) => ({
        ...t,
        destinationCodes: t.destinationCodes ?? [],
        checkInAt: at(t.checkInAt),
        deliveredAt: at(t.deliveredAt),
        taskDate: at(t.taskDate),
    }));
    const standbys: PnlStandbyInput[] = d.standbys.map((s) => ({
        ...s,
        startedAt: at(s.startedAt),
        endedAt: at(s.endedAt),
        createdAt: at(s.createdAt),
        taskRoute: route(s.taskRoute),
        taskCheckInAt: at(s.taskCheckInAt),
        taskDate: at(s.taskDate),
    }));
    const helperTasks: PnlHelperTaskInput[] = d.helperTasks.map((k) => ({ ...k, checkInAt: at(k.checkInAt), date: at(k.date) }));
    const fuelRows: PnlFuelRowInput[] = d.fuelRows.map((e) => ({
        id: e.id,
        truckId: e.truckId,
        plate: e.plate,
        date: new Date(e.date),
        amount: e.amount,
        status: e.status,
        volumeLiters: e.volumeLiters,
        odometer: e.odometer,
    }));
    const otherExpenses: PnlOtherExpenseInput[] = d.otherExpenses.map((e) => ({
        id: e.id,
        truckId: e.truckId,
        plate: e.plate,
        date: new Date(e.date),
        amount: e.amount,
        status: e.status,
        category: e.category,
    }));
    const maintenance: PnlMaintenanceInput[] = d.maintenance.map((m) => ({ ...m, checkOutAt: at(m.checkOutAt) }));
    return {
        inputs: {
            year,
            month,
            trips,
            standbys,
            helperTasks,
            trucks: d.trucks,
            distances: d.distances,
            fuelRows,
            otherExpenses,
            maintenance,
            renewals: d.renewals,
            rates: d.rates.map(toPnlRateRow),
            fixedCosts: d.fixedCosts.map(toPnlFixedCostVersion),
            driverIdentity: {},
            planBasisCustomerIds: d.planBasisCustomerIds,
        },
        hubLabels: d.hubLabels,
        trucks: d.trucks,
    };
}

export async function fetchPnlSources(year: number, fromMonth: number, toMonth: number, signal?: AbortSignal): Promise<PnlMonthSources> {
    const d = await goFetch<PnlSourcesDTO>(PNL_SOURCES_PATH, {
        signal,
        query: { from: toMonthKey(year, fromMonth), to: toMonthKey(year, toMonth) },
    });
    return toPnlMonthSources(d, year, toMonth);
}

/**
 * `['pnl','sources',from,to]`: one P&L month (`from = to`) or January → `lastMonth` of a year (the year view: one
 * request; `inputs.month` is `lastMonth`, `computePnlYear` sets it per month). The P&L is computed live from it
 * (ADR 0031 §9), so the cache is the list policy: a correction at source shows on the next visit.
 */
export function pnlSourcesQuery(year: number, fromMonth: number, toMonth: number) {
    return queryOptions({
        queryKey: queryKeys.pnl.sources(toMonthKey(year, fromMonth), toMonthKey(year, toMonth)),
        queryFn: ({ signal }) => fetchPnlSources(year, fromMonth, toMonth, signal),
        ...QUERY_POLICY.list,
    });
}
