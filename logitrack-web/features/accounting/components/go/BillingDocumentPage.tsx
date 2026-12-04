"use client";

/**
 * Billing Document over Go (T42, P3; Appendix E §E.2.3 row "billing-document"; developer-spec.md §6.14,
 * §9.9, §10.9; ADR 0005, 0008, 0027, 0028; R18, R62, R69, R89).
 *
 * One request per answer instead of the six-hop browser chain (`billing.ts:737`):
 * `['billing','rows',cust,y,m,{types,categories,plate,vehicleClass,reviewMonth}]` over
 * `GET /v1/billing/rows`, plus `['billing','standbyDiag',cust,y,m]` and `['billing','missingDate',cust,y,m]`,
 * all started by "Load" (no focus refetch, 5 min). The invoice set is the server's (`inInvoiceSet`,
 * `invoice` totals, the lines `POST /v1/billing/statements` inserts); the review filters (plate, vehicle
 * class, review month) narrow only the preview (`inPreview`, `preview` totals) and block the statement
 * while active. Unpriced rows carry their reason (R62). "Create statement" numbers and saves it in one
 * transaction; Go renders the PDF, the detail XLSX and the ZIP into `statement_documents` (R69), which the
 * documents dialog downloads (filenames with the customer's real code, WHT from the statement, R18). No
 * PDF or spreadsheet code runs in the browser.
 *
 * Repairs (a forced recompute, a standby customer) call the T38 routes (`../../api/billingWrites.go.ts`)
 * and invalidate only this month's keys.
 */
import { ListPager, useListPager } from "@/components/list-pager";
import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { AlertTriangle, FileText, Loader2, RefreshCw, Wrench, X } from "lucide-react";
import { toast } from "sonner";

import { useLanguage } from "@/context/language";
import { PageHeader } from "@/components/page-header";
import { useCan } from "@/features/auth/api/useMe";
import { apiErrorText } from "@/lib/apiError";
import { CustomerSearchSelect } from "@/components/entity-pickers";
import { VirtualTable } from "@/components/virtual-table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import {
    ALL_PARTIES,
    billingRowsQuery,
    createStatement,
    DEFAULT_ROWS_PARAMS,
    FILTER_NONE,
    INVOICE_CATEGORIES,
    INVOICE_TYPES,
    missingBillingDateQuery,
    rowsParamsComplete,
    standbyDiagnosticsQuery,
    type BillingRowDTO,
    type BillingRowsDTO,
    type BillingRowsParams,
    type RowFlag,
    type StandbyIssueDTO,
    type StatementDTO,
    type TripMissingBillingDateDTO,
} from "../../api/billing.go";
import { assignStandbyCustomer, computeStandbyBilling, repairTrips } from "../../api/billingWrites.go";

import { useCustomerLookup } from "../../api/useCustomerLookup";
import { ForceRepriceDialog } from "./ForceRepriceDialog";
import { JobCategoryBadge } from "./badges";
import { ApiErrorAlert, formatDateTime, formatDay, formatThbSatang as formatThb, MONTHS, monthName, yearOptions } from "./shared";
import { StatementDocumentsDialog } from "./StatementDocumentsDialog";

interface LoadedPeriod {
    customerId: string;
    year: number;
    month: number;
}


/** The `reviewMonth` option label: `MMMM yyyy` of a `yyyy-MM` value, or "no date". */
function reviewMonthLabel(value: string, language: string, none: string): string {
    if (value === FILTER_NONE) return none;
    const m = /^(\d{4})-(\d{2})$/.exec(value);
    return m ? `${monthName(Number(m[2]), language)} ${m[1]}` : value;
}

function toggle(list: readonly string[], value: string, on: boolean): string[] {
    return on ? [...new Set([...list, value])] : list.filter((v) => v !== value);
}

/** One flagged trip of the issue banner: its record and the number people look it up by. */
interface IssueTrip {
    id: string;
    label: string;
}

/** The number of a row in the banner: its trip number, a multi-drop stop's without the `-s{n}` suffix. */
function issueLabel(r: BillingRowDTO): string {
    const no = r.rowType === "multidrop_stop" ? r.tripNo?.replace(/-s\d+$/, "") : r.tripNo;
    return no || r.id.slice(0, 8);
}

/** The rows carrying a flag as whole trips (a multi-drop trip's stop rows once), in row order. */
function issueTrips(rows: BillingRowDTO[], flag: RowFlag): IssueTrip[] {
    const seen = new Map<string, IssueTrip>();
    for (const r of rows) {
        const id = r.tripId ?? r.standbyId ?? r.id;
        if (r.flags.includes(flag) && !seen.has(id)) seen.set(id, { id, label: issueLabel(r) });
    }
    return [...seen.values()];
}

const ISSUE_TRIPS_COLLAPSED = 12;
/** Trip numbers named in the "could not recompute" toast; the rest are counted. */
const FAILED_TRIPS_SHOWN = 15;

/** The trip numbers behind one banner line (main 1b49c225): the first few, "show all" for the rest. */
function IssueTripList({ trips }: { trips: IssueTrip[] }) {
    const { t } = useLanguage();
    // Remembers WHICH list was opened: a reload builds a new list, which starts collapsed again.
    const [opened, setOpened] = useState<IssueTrip[] | null>(null);
    if (trips.length === 0) return null;
    const expanded = opened === trips;
    return (
        <span className="mt-1 flex flex-wrap items-center gap-1">
            {(expanded ? trips : trips.slice(0, ISSUE_TRIPS_COLLAPSED)).map((trip) => (
                <code key={trip.id} className="rounded border bg-muted/40 px-1.5 py-0.5 text-xs text-foreground">
                    {trip.label}
                </code>
            ))}
            {trips.length > ISSUE_TRIPS_COLLAPSED ? (
                <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setOpened(expanded ? null : trips)}>
                    {expanded ? t("accounting.billingDocument.repair.showLess") : t("accounting.billingDocument.repair.showAll", { count: trips.length })}
                </Button>
            ) : null}
        </span>
    );
}

function StandbyIssuesPanel({ issues, period, canRepair }: { issues: StandbyIssueDTO[]; period: LoadedPeriod; canRepair: boolean }) {
    const { t } = useLanguage();
    const [open, setOpen] = useState(false);
    const [pick, setPick] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState<string | null>(null);
    if (issues.length === 0) return null;
    const unpriced = issues.filter((i) => i.reason !== "no_ended_at").length;
    const missingEndedAt = issues.length - unpriced;
    const fix = async (issue: StandbyIssueDTO) => {
        setBusy(issue.id);
        try {
            const month = { customerId: period.customerId, year: period.year, month: period.month };
            if (issue.reason === "no_customer") {
                const customerId = pick[issue.id];
                if (!customerId) return;
                await assignStandbyCustomer(issue.id, customerId, month);
                toast.success(t("accounting.billingDocument.standbyIssues.fixedNoAmount"));
            } else {
                const out = await computeStandbyBilling(issue.id, { month });
                if (out.blocked || out.blockedInvoiceNumber || out.invoiceNumber) {
                    toast.error(t("accounting.billingDocument.standbyIssues.blocked", { invoiceNumber: out.invoiceNumber ?? out.blockedInvoiceNumber ?? "" }));
                } else if (out.ok && out.billingEstimateThb != null) {
                    toast.success(t("accounting.billingDocument.standbyIssues.fixed", { amount: out.billingEstimateThb.toLocaleString() }));
                } else {
                    toast.error(`${t("accounting.billingDocument.standbyIssues.fixFailed")} ${out.error ?? ""}`);
                }
            }
        } catch (e) {
            toast.error(`${t("accounting.billingDocument.standbyIssues.fixFailed")} ${apiErrorText(e, t)}`);
        } finally {
            setBusy(null);
        }
    };
    return (
        <Alert variant="warning" data-testid="standby-issues">
            <AlertDescription className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                        <div className="text-sm">
                            <p className="font-medium">{t("accounting.billingDocument.standbyIssues.title", { count: issues.length })}</p>
                            <p className="text-muted-foreground">{t("accounting.billingDocument.standbyIssues.body", { unpriced, missingEndedAt })}</p>
                        </div>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setOpen((v) => !v)}>
                        {open ? t("accounting.billingDocument.standbyIssues.hide") : t("accounting.billingDocument.standbyIssues.show")}
                    </Button>
                </div>
                {open ? (
                    <div className="overflow-x-auto">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>{t("accounting.billingDocument.standbyIssues.col.reason")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.standbyIssues.col.driver")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.standbyIssues.col.route")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.standbyIssues.col.endedAt")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.standbyIssues.col.fix")}</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {issues.map((i) => (
                                    <TableRow key={`${i.reason}-${i.id}`}>
                                        <TableCell className="text-xs">
                                            {t(`accounting.billingDocument.standbyIssues.reason.${i.reason}`, i.reason)}
                                            {i.dryRunEstimateThb != null ? <span className="block text-muted-foreground">≈ {formatThb(i.dryRunEstimateThb)}</span> : null}
                                        </TableCell>
                                        <TableCell className="text-xs">{i.driverName ?? "—"}</TableCell>
                                        <TableCell className="text-xs">{[i.startLocation, i.endLocation].filter(Boolean).join(" → ") || "—"}</TableCell>
                                        <TableCell className="text-xs">
                                            {i.endedAt ? formatDateTime(i.endedAt) : t("accounting.billingDocument.standbyIssues.noEndedAtCell", { createdAt: formatDateTime(i.createdAt) })}
                                        </TableCell>
                                        <TableCell className="text-xs">
                                            {!canRepair ? (
                                                <span className="text-muted-foreground">{t("accounting.billingDocument.repair.adminOnly")}</span>
                                            ) : i.reason === "no_ended_at" ? (
                                                <span className="text-muted-foreground">{t("accounting.billingDocument.standbyIssues.notRepairableHere")}</span>
                                            ) : (
                                                <div className="flex items-center gap-2">
                                                    {i.reason === "no_customer" ? (
                                                        <CustomerSearchSelect
                                                            aria-label={t("accounting.billingDocument.standbyIssues.pickCustomer")}
                                                            value={pick[i.id] ?? ""}
                                                            onValueChange={(v) => setPick((p) => ({ ...p, [i.id]: v }))}
                                                            placeholder={t("accounting.billingDocument.standbyIssues.pickCustomer")}
                                                            size="sm"
                                                            className="w-44"
                                                        />
                                                    ) : null}
                                                    <Button
                                                        size="sm"
                                                        variant="outline"
                                                        disabled={busy !== null || (i.reason === "no_customer" && !pick[i.id])}
                                                        onClick={() => void fix(i)}
                                                    >
                                                        {busy === i.id ? <Loader2 className="h-3 w-3 animate-spin" /> : t("accounting.billingDocument.standbyIssues.priceNow")}
                                                    </Button>
                                                </div>
                                            )}
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                ) : null}
            </AlertDescription>
        </Alert>
    );
}

function IssuesPanel({
    data,
    missing,
    missingFailed,
    period,
    repairIds,
    canRepair,
}: {
    data: BillingRowsDTO;
    missing: TripMissingBillingDateDTO[];
    missingFailed: boolean;
    period: LoadedPeriod;
    repairIds: string[];
    canRepair: boolean;
}) {
    const { t } = useLanguage();
    const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
    const [result, setResult] = useState<string | null>(null);
    const [confirm, setConfirm] = useState(false);
    const customers = useCustomerLookup(period.customerId === ALL_PARTIES ? [] : [period.customerId]);
    const i = data.issues;
    // Every line names its trips. Lines worded "N trips" count trips (a multi-drop trip once); "N rows" lines keep
    // Go's row counts.
    const lists = useMemo(
        () => ({
            missing: missing.map((m) => ({ id: m.tripId, label: m.tripNo || m.tripId.slice(0, 8) })),
            suppWithFuel: issueTrips(data.rows, "supp_priced_with_fuel"),
            routeChanged: issueTrips(data.rows, "route_changed"),
            routeChangedFrozen: issueTrips(data.rows, "route_changed_frozen"),
            outOfPeriod: issueTrips(data.rows, "plan_date_out_of_period"),
            drifted: issueTrips(data.rows, "plan_date_drifted"),
            standbyOtherMonth: issueTrips(data.rows, "standby_plan_other_month"),
            noPlanDate: issueTrips(data.rows, "no_plan_date"),
            suppManualPrice: issueTrips(data.rows, "supp_manual_price_with_fuel"),
        }),
        [data.rows, missing]
    );
    const missingCount = lists.missing.length;
    const any =
        missingCount > 0 ||
        missingFailed ||
        i.suppPricedWithFuel > 0 ||
        i.routeChanged > 0 ||
        i.routeChangedFrozen > 0 ||
        i.planDateOutOfPeriod > 0 ||
        i.planDateDrifted > 0 ||
        i.standbyPlanOtherMonth > 0 ||
        i.noPlanDate > 0 ||
        i.suppManualPriceWithFuel > 0;
    if (!any) return null;
    const repair = async () => {
        const total = repairIds.length;
        setProgress({ done: 0, total });
        setResult(null);
        const { repriced, moved, unchanged, failed, failedIds, blocked } = await repairTrips(repairIds, period, (done) => setProgress({ done, total }));
        setProgress(null);
        if (failedIds.length > 0) {
            // Name the first few; a long run of failures (a missing rate card) would fill the screen. They stay listed
            // in the banner after the reload.
            const label = new Map(Object.values(lists).flat().map((x) => [x.id, x.label]));
            const names = failedIds.map((id) => label.get(id) ?? id.slice(0, 8));
            const named = names.slice(0, FAILED_TRIPS_SHOWN).join(", ");
            const more = names.length - FAILED_TRIPS_SHOWN;
            toast.error(
                more > 0
                    ? t("accounting.billingDocument.repair.failedTripsMore", { trips: named, more })
                    : t("accounting.billingDocument.repair.failedTrips", { trips: named }),
                { duration: 20000 }
            );
        }
        setResult(
            t("accounting.billingDocument.repair.result", { repriced, moved, unchanged, failed }) +
                (blocked.length > 0 ? ` ${t("accounting.billingDocument.repair.blocked", { invoiceNumbers: blocked.join(", ") })}` : "")
        );
    };
    return (
        <Alert variant="warning" data-testid="billing-issues">
            <AlertDescription className="space-y-3">
                <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                    <div className="space-y-1 text-sm">
                        <p className="font-medium">{t("accounting.billingDocument.repair.title")}</p>
                        <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                            {missingCount > 0 ? (
                                <li className="text-destructive">
                                    {t("accounting.billingDocument.repair.missingBillingDate", { count: missingCount })}
                                    <IssueTripList trips={lists.missing} />
                                </li>
                            ) : null}
                            {missingFailed ? <li className="text-destructive">{t("accounting.billingDocument.repair.missingCheckFailed")}</li> : null}
                            {i.suppPricedWithFuel > 0 ? (
                                <li className="text-destructive">
                                    {t("accounting.billingDocument.repair.suppWithFuel", { count: i.suppPricedWithFuel })}
                                    <IssueTripList trips={lists.suppWithFuel} />
                                </li>
                            ) : null}
                            {lists.routeChanged.length > 0 ? (
                                <li className="text-destructive">
                                    {t("accounting.billingDocument.repair.routeChanged", { count: lists.routeChanged.length })}
                                    <IssueTripList trips={lists.routeChanged} />
                                </li>
                            ) : null}
                            {lists.routeChangedFrozen.length > 0 ? (
                                <li className="text-destructive">
                                    {t("accounting.billingDocument.repair.routeChangedFrozen", { count: lists.routeChangedFrozen.length })}
                                    <IssueTripList trips={lists.routeChangedFrozen} />
                                </li>
                            ) : null}
                            {lists.outOfPeriod.length > 0 ? (
                                <li>
                                    {t("accounting.billingDocument.repair.outOfPeriod", { count: lists.outOfPeriod.length })}
                                    <IssueTripList trips={lists.outOfPeriod} />
                                </li>
                            ) : null}
                            {lists.drifted.length > 0 ? (
                                <li>
                                    {t("accounting.billingDocument.repair.drifted", { count: lists.drifted.length })}
                                    <IssueTripList trips={lists.drifted} />
                                </li>
                            ) : null}
                            {i.standbyPlanOtherMonth > 0 ? (
                                <li>
                                    {t("accounting.billingDocument.repair.standbyOtherMonth", { count: i.standbyPlanOtherMonth })}
                                    <IssueTripList trips={lists.standbyOtherMonth} />
                                </li>
                            ) : null}
                            {lists.noPlanDate.length > 0 ? (
                                <li>
                                    {t("accounting.billingDocument.repair.noPlanDate", { count: lists.noPlanDate.length })}
                                    <IssueTripList trips={lists.noPlanDate} />
                                </li>
                            ) : null}
                            {i.suppManualPriceWithFuel > 0 ? (
                                <li>
                                    {t("accounting.billingDocument.repair.suppManualPrice", { count: i.suppManualPriceWithFuel })}
                                    <IssueTripList trips={lists.suppManualPrice} />
                                </li>
                            ) : null}
                        </ul>
                        {data.basis === "plan" ? <p className="text-xs text-muted-foreground">{t("accounting.billingDocument.repair.limitation")}</p> : null}
                    </div>
                </div>
                {repairIds.length > 0 ? (
                    canRepair ? (
                        <Button size="sm" variant="outline" onClick={() => setConfirm(true)} disabled={progress !== null}>
                            {progress ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Wrench className="mr-2 h-4 w-4" />}
                            {progress
                                ? t("accounting.billingDocument.repair.running", { done: progress.done, total: progress.total })
                                : t("accounting.billingDocument.repair.button", { count: repairIds.length })}
                        </Button>
                    ) : (
                        <p className="text-xs text-muted-foreground">{t("accounting.billingDocument.repair.adminOnly")}</p>
                    )
                ) : null}
                {result ? <p className="text-xs text-muted-foreground">{result}</p> : null}
                {confirm ? <ForceRepriceDialog
                    scope={{
                        from: formatDay(data.periodFrom || `${period.year}-${String(period.month).padStart(2, "0")}-01`),
                        to: formatDay(data.periodTo || `${period.year}-${String(period.month).padStart(2, "0")}-${new Date(Date.UTC(period.year, period.month, 0)).getUTCDate()}`),
                        customer: period.customerId === ALL_PARTIES ? t("accounting.filter.all") : customers.label(period.customerId),
                        kinds: t("accounting.go.backfill.trips"),
                        limit: repairIds.length,
                    }}
                    onCancel={() => setConfirm(false)}
                    onConfirm={() => { setConfirm(false); void repair(); }}
                /> : null}
            </AlertDescription>
        </Alert>
    );
}

function UnpricedPanel({ data }: { data: BillingRowsDTO }) {
    const { t } = useLanguage();
    const [open, setOpen] = useState(false);
    if (data.unpriced.length === 0) return null;
    return (
        <Card data-testid="unpriced-rows">
            <CardContent className="space-y-3 pt-4">
                <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">{t("accounting.billingDocument.unpriced.title", { count: data.unpriced.length })}</p>
                    <Button variant="ghost" size="sm" onClick={() => setOpen((v) => !v)}>
                        {open ? t("accounting.billingDocument.standbyIssues.hide") : t("accounting.billingDocument.standbyIssues.show")}
                    </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t("accounting.billingDocument.unpriced.hint")}</p>
                {open ? (
                    <div className="max-h-80 overflow-auto">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>{t("accounting.billingDocument.table.tripNumber")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.standbyIssues.col.reason")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.table.route")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.table.vehicleType")}</TableHead>
                                    <TableHead>{t("accounting.billingDocument.table.deliveredDate")}</TableHead>
                                    <TableHead className="text-right">{t("accounting.billingDocument.unpriced.dryRun")}</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {data.unpriced.map((u) => (
                                    <TableRow key={u.id}>
                                        <TableCell className="font-mono text-xs">{u.tripNo ?? u.id.slice(0, 8)}</TableCell>
                                        <TableCell className="text-xs">
                                            {t(`accounting.billingDocument.unpriced.reason.${u.reason}`, u.reason)}
                                            <span className="block text-xs text-muted-foreground">{t(`accounting.billingDocument.unpriced.source.${u.reasonSource}`, u.reasonSource)}</span>
                                        </TableCell>
                                        <TableCell className="text-xs">{[u.hubDisplayName, u.destinationDisplayName].filter(Boolean).join(" → ") || "—"}</TableCell>
                                        <TableCell className="text-xs">{u.vehicleClass ?? u.lookupVehicleClass ?? "—"}</TableCell>
                                        <TableCell className="text-xs">{formatDateTime(u.deliveredAt)}</TableCell>
                                        <TableCell className="text-right font-mono text-xs">{u.dryRunEstimateThb != null ? formatThb(u.dryRunEstimateThb) : "—"}</TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                ) : null}
            </CardContent>
        </Card>
    );
}

const col = createColumnHelper<BillingRowDTO>();
const NO_MISSING: TripMissingBillingDateDTO[] = [];

export function BillingDocumentPage() {
    const { t, language } = useLanguage();
    const canRecompute = useCan("accounting:recompute_force").allowed;
    const canEditRates = useCan("accounting:edit_rate_card").allowed;
    const now = new Date();
    const [month, setMonth] = useState(now.getMonth() + 1);
    const [year, setYear] = useState(now.getFullYear());
    const [customerId, setCustomerId] = useState<string>(ALL_PARTIES);
    const [loaded, setLoaded] = useState<LoadedPeriod | null>(null);
    const [params, setParams] = useState<BillingRowsParams>(DEFAULT_ROWS_PARAMS);
    const [showActualPickup, setShowActualPickup] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState<StatementDTO | null>(null);

    const rows = useQuery({
        ...billingRowsQuery(loaded?.customerId ?? "", loaded?.year ?? 0, loaded?.month ?? 0, params, loaded !== null),
        placeholderData: keepPreviousData,
    });
    const diag = useQuery(standbyDiagnosticsQuery(loaded?.customerId ?? "", loaded?.year ?? 0, loaded?.month ?? 0, loaded !== null));
    const missing = useQuery(missingBillingDateQuery(loaded?.customerId ?? "", loaded?.year ?? 0, loaded?.month ?? 0, loaded !== null));
    // Go refuses an empty type or category list (422), so with a group unticked the rows query does not run
    // and the page asks for a tick. The toggle panel stays on screen whenever a period is loaded, its counts
    // from the last answer (the placeholder while the query is off, nothing after an error), so a failed or
    // empty selection can always be corrected there.
    const complete = rowsParamsComplete(params);
    const data = complete ? rows.data : undefined;
    const panel = rows.data;

    const load = () => {
        const next = { customerId, year, month };
        if (loaded && loaded.customerId === next.customerId && loaded.year === next.year && loaded.month === next.month) {
            // refetch() runs even a disabled query: never with an empty list.
            if (complete) void rows.refetch();
            void diag.refetch();
            void missing.refetch();
        } else {
            setParams((p) => ({ ...p, plate: "", vehicleClass: "", reviewMonth: "" }));
            setLoaded(next);
        }
        setSaved(null);
    };

    const reviewActive = params.plate !== "" || params.vehicleClass !== "" || params.reviewMonth !== "";
    const stale = loaded !== null && (loaded.customerId !== customerId || loaded.year !== year || loaded.month !== month);
    const previewRows = useMemo(() => (data?.rows ?? []).filter((r) => r.inPreview), [data]);
    // The period is one read (its totals need every row); the table shows it a page at a time.
    const { pageRows, pager } = useListPager(previewRows, {}, [loaded, params]);
    const basisLabel =
        loaded?.customerId === ALL_PARTIES || data?.basis == null
            ? "all"
            : data.basis === "plan"
              ? "plan"
              : "delivered";
    const reviewAxisPlan = data?.basis !== "plan";
    const canCreate = !!data && data.documentable && !reviewActive && !stale && loaded?.customerId !== ALL_PARTIES;
    const totals = reviewActive ? data?.preview : data?.invoice;
    const whtRate = totals?.withholdingTaxRate;
    const repairIds = useMemo(() => {
        const ids = new Set<string>(data?.issues.repairTripIds ?? []);
        for (const m of missing.data ?? []) ids.add(m.tripId);
        return [...ids];
    }, [data, missing.data]);

    const create = async () => {
        if (!loaded || !data) return;
        setSaving(true);
        try {
            const s = await createStatement({
                customerId: loaded.customerId,
                year: loaded.year,
                month: loaded.month,
                types: [...params.types],
                categories: [...params.categories],
                showActualPickup,
            });
            setSaved(s);
            toast.success(t("accounting.billingDocument.save.saved", { invoiceNumber: s.invoiceNumber }));
        } catch (e) {
            toast.error(`${t("accounting.billingDocument.save.error")} ${apiErrorText(e, t)}`);
        } finally {
            setSaving(false);
        }
    };

    const columns = useMemo(
        () => [
            col.display({
                id: "trip",
                header: () => t("accounting.billingDocument.table.tripNumber"),
                cell: ({ row: { original: r } }) => (
                    <div className="flex flex-col gap-1 font-mono text-xs">
                        <span>{r.tripNo ?? r.id.slice(0, 8)}</span>
                        <Badge variant="outline" className="w-fit px-1 py-0 text-xs">
                            {r.rowType === "standby"
                                ? t("accounting.billingDocument.badge.standby")
                                : r.rowType === "multidrop_stop"
                                  ? t("accounting.billingDocument.badge.stopN", { n: r.stopIndex ?? 0 })
                                  : t("accounting.billingDocument.badge.trip")}
                        </Badge>
                    </div>
                ),
            }),
            col.display({
                id: "plan",
                header: () => t("accounting.billingDocument.table.planDate"),
                cell: ({ row: { original: r } }) =>
                    r.flags.includes("plan_date_drifted") ? (
                        <span className="text-warning" title={t("accounting.billingDocument.table.planDateDrift")}>
                            {formatDay(r.planDate)} ⚠
                        </span>
                    ) : (
                        formatDay(r.planDate)
                    ),
                meta: { cellClassName: "whitespace-nowrap text-xs" },
            }),
            col.display({
                id: "delivered",
                header: () => t("accounting.billingDocument.table.deliveredDate"),
                cell: ({ row: { original: r } }) => formatDateTime(r.deliveredAt),
                meta: { cellClassName: "whitespace-nowrap text-xs" },
            }),
            ...(showActualPickup
                ? [
                      col.display({
                          id: "pickup",
                          header: () => t("accounting.billingDocument.table.actualPickup"),
                          cell: ({ row: { original: r } }) => formatDateTime(r.actualPickupAt),
                          meta: { cellClassName: "whitespace-nowrap text-xs" },
                      }),
                  ]
                : []),
            col.display({
                id: "route",
                header: () => t("accounting.billingDocument.table.route"),
                cell: ({ row: { original: r } }) => {
                    const origin = r.originHubCode || r.lookupHubCode || r.hubDisplayName;
                    const dest = r.destinationDisplayName || r.lookupDestinationCode;
                    const route = [origin, dest].filter(Boolean).join(" → ") || "—";
                    const drift = r.routeDrift;
                    if (!drift) return route;
                    // The documents print the priced route; the task's current one is shown beside it for review.
                    const now = [drift.origin ? drift.taskOrigin : origin, drift.destination ? drift.taskDestination : dest].filter(Boolean).join(" → ");
                    return (
                        <div className="flex flex-col gap-0.5" title={t("accounting.billingDocument.table.routeDrift")}>
                            <span className="text-destructive">{route} ⚠</span>
                            <span className="text-muted-foreground">{t("accounting.billingDocument.table.taskRoute", { route: now })}</span>
                        </div>
                    );
                },
                meta: { cellClassName: "text-xs" },
            }),
            col.display({
                id: "class",
                header: () => t("accounting.billingDocument.table.vehicleType"),
                cell: ({ row: { original: r } }) => (r.vehicleClass ? <Badge variant="outline">{r.vehicleClass}</Badge> : "—"),
            }),
            col.display({
                id: "plate",
                header: () => t("accounting.billingDocument.filters.licensePlate"),
                cell: ({ row: { original: r } }) => r.truckLicensePlate ?? "—",
                meta: { cellClassName: "whitespace-nowrap text-xs" },
            }),
            col.display({
                id: "driver",
                header: () => t("accounting.billingDocument.table.driver"),
                cell: ({ row: { original: r } }) => r.driverName ?? "—",
                meta: { cellClassName: "text-xs" },
            }),
            col.display({
                id: "category",
                header: () => t("accounting.billingDocument.table.jobCategory"),
                cell: ({ row: { original: r } }) => (
                    <div className="flex flex-col items-start gap-1">
                        <JobCategoryBadge value={r.jobCategory} kind={r.rowType} />
                        {r.flags.includes("supp_priced_with_fuel") ? (
                            <Badge variant="destructive" className="w-fit">
                                {t("accounting.billingDocument.badge.suppWithFuel")}
                            </Badge>
                        ) : null}
                        {r.flags.includes("supp_manual_price_with_fuel") ? (
                            <Badge variant="outline" className="w-fit px-1 py-0 text-xs text-muted-foreground">
                                {t("accounting.billingDocument.badge.suppManualPrice")}
                            </Badge>
                        ) : null}
                    </div>
                ),
            }),
            col.display({
                id: "amount",
                header: () => t("accounting.billingDocument.table.billingAmount"),
                cell: ({ row: { original: r } }) => (
                    <span className={r.inInvoiceSet ? "" : "text-muted-foreground line-through"} title={r.inInvoiceSet ? undefined : t("accounting.billingDocument.table.notInInvoice")}>
                        {formatThb(r.estimateThb)}
                    </span>
                ),
                meta: { headerClassName: "text-right", cellClassName: "text-right font-mono" },
            }),
        ],
        [t, showActualPickup]
    );

    const options = panel?.filterOptions ?? {};
    const typeLabel: Record<string, string> = {
        trip: t("accounting.billingDocument.types.trip"),
        standby: t("accounting.billingDocument.types.standby"),
        multidrop: t("accounting.billingDocument.types.multidrop"),
    };
    const categoryLabel: Record<string, string> = {
        PRIMARY: t("accounting.billingDocument.badge.jobCategoryPrimary"),
        SUPPLEMENTARY: t("accounting.billingDocument.badge.jobCategorySupplementary"),
        unverified: t("accounting.billingDocument.badge.jobCategoryUnknown"),
    };

    return (
        <div className="flex flex-col gap-section">
            <PageHeader title={t("nav.billingDocument")} description={t("accounting.billingDocument.subtitle")} />

            <Card>
                <CardHeader>
                    <CardTitle className="text-base">{t("accounting.billingDocument.filters.title")}</CardTitle>
                    <p className="text-xs text-muted-foreground">{t(`accounting.billingDocument.filters.periodHint.${basisLabel}`)}</p>
                </CardHeader>
                <CardContent className="flex flex-wrap items-end gap-4">
                    <div className="space-y-1">
                        <Label className="flex items-center gap-1.5">
                            {basisLabel === "plan" ? t("accounting.billingDocument.filters.planMonth") : t("accounting.billingDocument.filters.deliveredMonth")}
                            <Badge variant="secondary" className="px-1 py-0 text-xs font-normal">
                                {t("accounting.billingDocument.filters.billingPeriodTag")}
                            </Badge>
                        </Label>
                        <Select value={String(month)} onValueChange={(v) => setMonth(Number(v))}>
                            <SelectTrigger aria-label={basisLabel === "plan" ? t("accounting.billingDocument.filters.planMonth") : t("accounting.billingDocument.filters.deliveredMonth")} className="w-44">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {MONTHS.map((m) => (
                                    <SelectItem key={m} value={String(m)}>
                                        {monthName(m, language)}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1">
                        <Label>{t("accounting.billingDocument.filters.year")}</Label>
                        <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
                            <SelectTrigger aria-label={t("accounting.billingDocument.filters.year")} className="w-28">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {yearOptions().map((y) => (
                                    <SelectItem key={y} value={String(y)}>
                                        {y}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1">
                        <Label>{t("accounting.billingDocument.filters.customer")}</Label>
                        <CustomerSearchSelect
                            aria-label={t("accounting.billingDocument.filters.customer")}
                            value={customerId}
                            onValueChange={(id) => setCustomerId(id || ALL_PARTIES)}
                            allValue={ALL_PARTIES}
                            allLabel={t("accounting.billingDocument.filters.allCustomers")}
                            className="min-w-[200px]"
                        />
                    </div>
                    <div className="space-y-1">
                        <Label>&nbsp;</Label>
                        <Button type="button" variant={showActualPickup ? "default" : "outline"} aria-pressed={showActualPickup} onClick={() => setShowActualPickup((v) => !v)}>
                            {showActualPickup ? t("accounting.billingDocument.actualPickup.hide") : t("accounting.billingDocument.actualPickup.show")}
                        </Button>
                    </div>
                    <Button onClick={load} disabled={rows.isFetching} variant="outline">
                        {rows.isFetching ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                        {t("accounting.billingDocument.filters.load")}
                    </Button>
                </CardContent>

                {loaded ? (
                    <CardContent className="flex flex-wrap items-end gap-4 border-t pt-4" data-testid="row-toggles">
                        <div className="space-y-1">
                            <Label>{t("accounting.billingDocument.filters.licensePlate")}</Label>
                            <Select value={params.plate || "__all__"} onValueChange={(v) => setParams((p) => ({ ...p, plate: v === "__all__" ? "" : v }))}>
                                <SelectTrigger aria-label={t("accounting.billingDocument.filters.licensePlate")} className="w-48">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__all__">{t("accounting.billingDocument.filters.allLicensePlates")}</SelectItem>
                                    {(options.plates ?? []).map((o) => (
                                        <SelectItem key={o.value} value={o.value}>
                                            {o.value === FILTER_NONE ? t("accounting.billingDocument.filters.plateNotSpecified") : o.label} ({o.count})
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <Label>{t("accounting.billingDocument.filters.vehicleClass")}</Label>
                            <Select
                                value={params.vehicleClass || "__all__"}
                                onValueChange={(v) => setParams((p) => ({ ...p, vehicleClass: v === "__all__" ? "" : v }))}
                            >
                                <SelectTrigger aria-label={t("accounting.billingDocument.filters.vehicleClass")} className="w-48">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__all__">{t("accounting.billingDocument.filters.allVehicleClasses")}</SelectItem>
                                    {(options.vehicleClasses ?? []).map((o) => (
                                        <SelectItem key={o.value} value={o.value}>
                                            {o.value === FILTER_NONE ? t("accounting.billingDocument.filters.vehicleClassNotSpecified") : o.label} ({o.count})
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <Label className="flex items-center gap-1.5">
                                {reviewAxisPlan ? t("accounting.billingDocument.filters.planMonth") : t("accounting.billingDocument.filters.deliveredMonth")}
                                <Badge variant="outline" className="px-1 py-0 text-xs font-normal">
                                    {t("accounting.billingDocument.filters.reviewTag")}
                                </Badge>
                            </Label>
                            <Select
                                value={params.reviewMonth || "__all__"}
                                onValueChange={(v) => setParams((p) => ({ ...p, reviewMonth: v === "__all__" ? "" : v }))}
                            >
                                <SelectTrigger aria-label={reviewAxisPlan ? t("accounting.billingDocument.filters.planMonth") : t("accounting.billingDocument.filters.deliveredMonth")} className="w-52">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__all__">{t("accounting.billingDocument.filters.allMonths")}</SelectItem>
                                    {(options.reviewMonths ?? []).map((o) => (
                                        <SelectItem key={o.value} value={o.value}>
                                            {reviewMonthLabel(o.value, language, t("accounting.billingDocument.filters.monthNotSpecified"))} ({o.count})
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        {reviewActive ? (
                            <Button
                                variant="ghost"
                                size="sm"
                                className="h-9 text-muted-foreground"
                                onClick={() => setParams((p) => ({ ...p, plate: "", vehicleClass: "", reviewMonth: "" }))}
                            >
                                <X className="mr-1.5 h-4 w-4" />
                                {t("accounting.billingDocument.filters.clearReviewFilters")}
                            </Button>
                        ) : null}
                        <div className="ml-2 space-y-1.5 border-l pl-4">
                            <Label className="text-xs text-muted-foreground">{t("accounting.billingDocument.types.title")}</Label>
                            <div className="flex flex-col gap-2">
                                {INVOICE_TYPES.map((ty) => (
                                    <label key={ty} className="flex cursor-pointer items-center gap-2 text-sm">
                                        <Checkbox
                                            checked={params.types.includes(ty)}
                                            onCheckedChange={(v) => setParams((p) => ({ ...p, types: toggle(p.types, ty, v === true) }))}
                                        />
                                        <Badge variant="outline">{typeLabel[ty]}</Badge>
                                        <Badge variant="secondary" className="px-1.5 py-0 text-xs">
                                            {panel?.typeCounts[ty] ?? 0}
                                        </Badge>
                                    </label>
                                ))}
                            </div>
                        </div>
                        <div className="ml-2 space-y-1.5 border-l pl-4">
                            <Label className="text-xs text-muted-foreground">{t("accounting.billingDocument.table.jobCategory")}</Label>
                            <div className="flex flex-col gap-2">
                                {INVOICE_CATEGORIES.map((c) => (
                                    <label key={c} className={`flex cursor-pointer items-center gap-2 text-sm ${c === "unverified" ? "text-destructive" : ""}`}>
                                        <Checkbox
                                            checked={params.categories.includes(c)}
                                            onCheckedChange={(v) => setParams((p) => ({ ...p, categories: toggle(p.categories, c, v === true) }))}
                                        />
                                        {categoryLabel[c]}
                                        <Badge variant="secondary" className="px-1.5 py-0 text-xs">
                                            {panel?.categoryCounts[c] ?? 0}
                                        </Badge>
                                    </label>
                                ))}
                            </div>
                        </div>
                    </CardContent>
                ) : null}
            </Card>

            {complete ? <ApiErrorAlert error={rows.error} title={t("accounting.billingDocument.loadError")} /> : null}
            {diag.error ? <ApiErrorAlert error={diag.error} title={t("accounting.billingDocument.standbyIssues.queryFailedTitle")} /> : null}

            {loaded && diag.data ? (
                <StandbyIssuesPanel
                    issues={[...diag.data.unpriced, ...diag.data.missingEndedAt]}
                    period={loaded}
                    canRepair={canEditRates}
                />
            ) : null}
            {loaded && data ? (
                <IssuesPanel
                    data={data}
                    missing={missing.data ?? NO_MISSING}
                    missingFailed={missing.isError}
                    period={loaded}
                    repairIds={repairIds}
                    canRepair={canRecompute}
                />
            ) : null}
            {data ? <UnpricedPanel data={data} /> : null}

            {data && totals ? (
                <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-3">
                        <Card>
                            <CardContent className="pb-3 pt-4">
                                <p className="text-xs text-muted-foreground">{typeLabel.trip}</p>
                                <p className="text-xl font-semibold tabular-nums">{totals.tripOnlyCount}</p>
                                <p className="font-mono text-sm tabular-nums font-semibold">{formatThb(totals.tripSubtotal)}</p>
                            </CardContent>
                        </Card>
                        <Card>
                            <CardContent className="pb-3 pt-4">
                                <p className="text-xs text-muted-foreground">{typeLabel.standby}</p>
                                <p className="text-xl font-semibold tabular-nums">{totals.standbyCount}</p>
                                <p className="font-mono text-sm tabular-nums font-semibold">{formatThb(totals.standbySubtotal)}</p>
                            </CardContent>
                        </Card>
                        <Card>
                            <CardContent className="pb-3 pt-4">
                                <p className="text-xs text-muted-foreground">{typeLabel.multidrop}</p>
                                <p className="text-xl font-semibold tabular-nums">{totals.multiDropCount}</p>
                                <p className="font-mono text-sm tabular-nums font-semibold">{formatThb(totals.multiDropSubtotal)}</p>
                            </CardContent>
                        </Card>
                    </div>
                    <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                        <Card>
                            <CardContent className="pt-4">
                                <p className="text-xs text-muted-foreground">{t("accounting.billingDocument.summary.tripCount")}</p>
                                <p className="text-2xl font-semibold tabular-nums">{totals.rowCount}</p>
                            </CardContent>
                        </Card>
                        <Card>
                            <CardContent className="pt-4">
                                <p className="text-xs text-muted-foreground">{t("accounting.billingDocument.summary.total")}</p>
                                <p className="text-2xl font-semibold tabular-nums">{formatThb(totals.grandTotal)}</p>
                            </CardContent>
                        </Card>
                        <Card>
                            <CardContent className="pt-4">
                                <p className="text-xs text-muted-foreground">
                                    {whtRate != null
                                        ? t("accounting.billingDocument.summary.withholdingTaxRate", { rate: (whtRate * 100).toFixed(2).replace(/\.?0+$/, "") })
                                        : t("accounting.billingDocument.summary.withholdingTaxNoRate")}
                                </p>
                                <p className="text-2xl font-semibold tabular-nums">-{formatThb(totals.withholdingTax)}</p>
                            </CardContent>
                        </Card>
                        <Card>
                            <CardContent className="pt-4">
                                <p className="text-xs text-muted-foreground">{t("accounting.billingDocument.summary.netTotal")}</p>
                                <p className="text-2xl font-semibold tabular-nums">{formatThb(totals.net)}</p>
                            </CardContent>
                        </Card>
                    </div>
                    {reviewActive ? <p className="text-xs text-warning">{t("accounting.billingDocument.summary.previewTotals")}</p> : null}
                </div>
            ) : null}

            {data && data.rows.length > 0 ? (
                <Card>
                    <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-4">
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                            <FileText className="h-4 w-4" />
                            <span>{t("accounting.billingDocument.statement.files")}</span>
                        </div>
                        <Button onClick={() => void create()} disabled={!canCreate || saving}>
                            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FileText className="mr-2 h-4 w-4" />}
                            {saving ? t("accounting.billingDocument.save.saving") : t("accounting.billingDocument.statement.create")}
                        </Button>
                    </CardContent>
                    {loaded?.customerId === ALL_PARTIES ? (
                        <CardContent className="pt-0">
                            <p className="text-xs text-warning">{t("accounting.billingDocument.download.selectCustomerWarning")}</p>
                        </CardContent>
                    ) : null}
                    {reviewActive ? (
                        <CardContent className="pt-0">
                            <p className="text-xs text-warning">{t("accounting.billingDocument.download.reviewFilterActive")}</p>
                        </CardContent>
                    ) : null}
                    {stale ? (
                        <CardContent className="pt-0">
                            <p className="text-xs text-warning">{t("accounting.billingDocument.download.staleBasis")}</p>
                        </CardContent>
                    ) : null}
                    {data.outsideReach > 0 ? (
                        <CardContent className="pt-0">
                            <p className="text-xs text-warning">{t("accounting.billingDocument.statement.outsideReach", { count: data.outsideReach })}</p>
                        </CardContent>
                    ) : null}
                    {!data.documentable && data.outsideReach === 0 && loaded?.customerId !== ALL_PARTIES ? (
                        <CardContent className="pt-0">
                            <p className="text-xs text-warning">{t("accounting.billingDocument.statement.nothingToBill")}</p>
                        </CardContent>
                    ) : null}
                </Card>
            ) : null}

            {data ? (
                <Card>
                    <CardHeader>
                        <CardTitle className="text-base">{t("accounting.billingDocument.table.title", { count: previewRows.length })}</CardTitle>
                    </CardHeader>
                    <CardContent className="p-0">
                        <VirtualTable
                            data={pageRows}
                            columns={columns}
                            getRowId={(r) => r.id}
                            aria-label={t("accounting.billingDocument.table.title", { count: previewRows.length })}
                            emptyState={<p className="py-8 text-center text-sm text-muted-foreground">{t("accounting.billingDocument.empty")}</p>}
                            resetScrollKey={JSON.stringify([loaded, params])}
                            maxHeight={640}
                        />
                        <ListPager {...pager} className="border-t px-4 py-3" />
                    </CardContent>
                </Card>
            ) : loaded && !complete ? (
                <Card>
                    <CardContent className="pt-6 text-center text-sm text-warning" data-testid="toggles-incomplete">
                        {t("accounting.go.billingDocument.tickOne")}
                    </CardContent>
                </Card>
            ) : !rows.isFetching ? (
                <Card>
                    <CardContent className="pt-6 text-center text-sm text-muted-foreground">{t("accounting.billingDocument.empty")}</CardContent>
                </Card>
            ) : null}

            {saved ? <StatementDocumentsDialog statement={saved} onClose={() => setSaved(null)} /> : null}
        </div>
    );
}
