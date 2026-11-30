/**
 * P&L settings over Go (ADR 0031, spec §4.2/§4.8; `internal/pnl`, migration 0030). Rows are created or voided,
 * never edited or deleted: Go answers the void-only rule (409 `announcement_immutable` on a second void) and the
 * database refuses any other change.
 *
 * - `['pnl','rates']`: `GET /v1/pnl/rates` (every row of the acting tenant, voided ones included);
 * - `['pnl','fixedCosts']`: `GET /v1/pnl/fixed-costs` (every version of every item);
 * - writes: `POST /v1/pnl/rates`, `POST /v1/pnl/fixed-costs` (a new item, or a version with `itemId`), and
 *   `POST /v1/pnl/{rates,fixed-costs}/{id}/void`. Every write marks the `['pnl']` keys stale (the month and year
 *   views read the settings through `GET /v1/pnl/sources`).
 *
 * The author of a row is the signed-in user: Go stamps `createdBy` / `createdByName` itself.
 */
import { goFetch, goPath } from "@/lib/goFetch";
import { fetchAllPages } from "@/lib/goPages";
import { getQueryClient } from "@/lib/queryClient";
import { queryKeys } from "@/lib/queryKeys";
import {
    pnlFixedCostInputSchema,
    pnlRateInputSchema,
    pnlVoidInputSchema,
    type PnlFixedCostInput,
    type PnlFixedCostVersion,
    type PnlRateInput,
    type PnlRateRow,
} from "@/validate/pnlSettingsSchema";

export const PNL_RATES_PATH = "/v1/pnl/rates";
export const PNL_FIXED_COSTS_PATH = "/v1/pnl/fixed-costs";

interface AuditDTO {
    createdAt: string;
    createdBy: string | null;
    createdByName: string | null;
    voided: boolean;
    voidedAt: string | null;
    voidedBy: string | null;
    voidedReason: string | null;
}

/** `GET /v1/pnl/rates` item (internal/pnl `Rate`). */
export interface PnlRateDTO extends AuditDTO {
    id: string;
    kind: PnlRateRow["kind"];
    amountThb: number;
    effectiveFrom: string;
    note: string | null;
}

/** `GET /v1/pnl/fixed-costs` item (internal/pnl `FixedCost`). */
export interface PnlFixedCostDTO extends AuditDTO {
    id: string;
    itemId: string;
    name: string;
    category: PnlFixedCostVersion["category"];
    categoryLabel: string | null;
    scope: PnlFixedCostVersion["scope"];
    truckId: string | null;
    truckPlate: string | null;
    frequency: PnlFixedCostVersion["frequency"];
    amountThb: number;
    effectiveFromMonth: string;
    effectiveToMonth: string | null;
    isStop: boolean;
    note: string | null;
}

const opt = (v: string | null | undefined): string | undefined => v ?? undefined;
const instant = (v: string | null | undefined): Date | null => (v ? new Date(v) : null);

function audit(d: AuditDTO) {
    return {
        createdAt: instant(d.createdAt),
        createdBy: opt(d.createdBy),
        createdByName: opt(d.createdByName),
        voided: d.voided,
        voidedAt: instant(d.voidedAt),
        voidedBy: opt(d.voidedBy),
        voidedReason: opt(d.voidedReason),
    };
}

export function toPnlRateRow(d: PnlRateDTO): PnlRateRow {
    return { id: d.id, kind: d.kind, amountThb: d.amountThb, effectiveFrom: d.effectiveFrom, note: opt(d.note), ...audit(d) };
}

export function toPnlFixedCostVersion(d: PnlFixedCostDTO): PnlFixedCostVersion {
    return {
        id: d.id,
        itemId: d.itemId,
        name: d.name,
        category: d.category,
        categoryLabel: opt(d.categoryLabel),
        scope: d.scope,
        truckId: opt(d.truckId),
        truckPlate: opt(d.truckPlate),
        frequency: d.frequency,
        amountThb: d.amountThb,
        effectiveFromMonth: d.effectiveFromMonth,
        effectiveToMonth: opt(d.effectiveToMonth),
        isStop: d.isStop,
        note: opt(d.note),
        ...audit(d),
    };
}

export async function listPnlRates(signal?: AbortSignal): Promise<PnlRateRow[]> {
    return (await goFetch<PnlRateDTO[]>(PNL_RATES_PATH, { signal })).map(toPnlRateRow);
}

export async function listPnlFixedCosts(signal?: AbortSignal): Promise<PnlFixedCostVersion[]> {
    return (await goFetch<PnlFixedCostDTO[]>(PNL_FIXED_COSTS_PATH, { signal })).map(toPnlFixedCostVersion);
}

async function invalidatePnl() {
    await getQueryClient().invalidateQueries({ queryKey: queryKeys.pnl.all() });
}

export async function addPnlRate(input: PnlRateInput): Promise<PnlRateRow> {
    const parsed = pnlRateInputSchema.parse(input);
    const out = await goFetch<PnlRateDTO>(PNL_RATES_PATH, {
        method: "POST",
        body: { ...parsed, note: parsed.note?.trim() || undefined },
        idempotencyKey: true,
    });
    await invalidatePnl();
    return toPnlRateRow(out);
}

/**
 * Append a fixed-cost version. Omit `itemId` to start a new item (Go keys it); pass it to change the amount or stop
 * the item from `effectiveFromMonth`. The plate is the truck's, read by Go.
 */
export async function addPnlFixedCostVersion(input: PnlFixedCostInput, itemId?: string): Promise<PnlFixedCostVersion> {
    const p = pnlFixedCostInputSchema.parse(input);
    const out = await goFetch<PnlFixedCostDTO>(PNL_FIXED_COSTS_PATH, {
        method: "POST",
        body: {
            itemId,
            name: p.name,
            category: p.category,
            categoryLabel: p.category === "custom" ? p.categoryLabel : undefined,
            scope: p.scope,
            truckId: p.scope === "truck" ? p.truckId : undefined,
            frequency: p.frequency,
            amountThb: p.amountThb,
            effectiveFromMonth: p.effectiveFromMonth,
            effectiveToMonth: p.effectiveToMonth,
            isStop: p.isStop === true,
            note: p.note?.trim() || undefined,
        },
        idempotencyKey: true,
    });
    await invalidatePnl();
    return toPnlFixedCostVersion(out);
}

async function voidRow(path: string, reason: string): Promise<void> {
    const { reason: r } = pnlVoidInputSchema.parse({ reason });
    await goFetch(path, { method: "POST", body: { reason: r } });
    await invalidatePnl();
}

export const voidPnlRate = (id: string, reason: string) => voidRow(goPath`/v1/pnl/rates/${id}/void`, reason);
export const voidPnlFixedCostVersion = (id: string, reason: string) => voidRow(goPath`/v1/pnl/fixed-costs/${id}/void`, reason);

/** `GET /v1/trucks` item, the fields the fixed-cost truck picker uses. */
interface TruckRowDTO {
    id: string;
    tenantId: string;
    licensePlate: string;
}

/**
 * The acting tenant's own trucks for the per-truck items (main listed the trucks that were neither
 * `ownershipType: "subcontractor"` nor carried a `subcontractorId`; on Go a carrier's truck is in another tenant).
 */
export async function listOwnTrucks(tenantId: string, signal?: AbortSignal): Promise<Array<{ id: string; plate: string }>> {
    const rows = await fetchAllPages<TruckRowDTO>("/v1/trucks", { ownership: "own", tenantId }, { signal });
    return rows
        .filter((r) => r.tenantId === tenantId)
        .map((r) => ({ id: r.id, plate: r.licensePlate || r.id }))
        .sort((a, b) => a.plate.localeCompare(b.plate));
}
