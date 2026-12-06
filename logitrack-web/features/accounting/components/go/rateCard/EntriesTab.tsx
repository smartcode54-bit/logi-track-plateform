"use client";

import { Field as AccessibleField } from "@/features/accounting/components/go/shared";

/**
 * The rate entries tab (T42): `['rateCard','entries',cust]`, server pages of 100 (`GET
 * /v1/billing/rate-entries?customerId&includeVoided`), enabled only while the tab is shown. Source,
 * destination, class and search narrow the loaded pages (the server pages by customer only). A manual row
 * (`POST`), an import (`POST .../import`) and a void (`POST .../{id}/void`) refetch only this customer's
 * key and the `all` view (`rateCardChangedKeys`); the rate card's other tables stay cached. The customer
 * column and the export name each loaded row's customer by id (`useCustomerLookup`). A base price (ADR 0032:
 * a customer priced by fuel band steps, `['rateCard','fuelPricing',cust]`) carries a "Base" badge, and a manual
 * row for such a customer is written as a base price.
 */
import { useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { Ban, Download, Loader2, Plus, Upload } from "lucide-react";
import { toast } from "sonner";

import { useLanguage } from "@/context/language";
import { apiErrorText } from "@/lib/apiError";
import { CustomerSearchSelect } from "@/components/entity-pickers";
import { LazyDialogLoading } from "@/components/lazy-dialog";
import { ListPager, useListPager } from "@/components/list-pager";
import { VirtualTable } from "@/components/virtual-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { stepBandRange } from "@/lib/billingCompute";
import { SOC_DESTINATIONS, TASK_TRUCK_TYPE_ENUM } from "@/validate/taskSchema";

import { hubLabel, hubPicksQuery } from "../../../api/pickers.go";
import {
    ALL_CUSTOMERS,
    createRateEntry,
    filterRateEntries,
    fuelPricingQuery,
    rateEntriesQuery,
    rateEntryRows,
    voidRateEntry,
    type JobCategory,
    type RateEntryDTO,
} from "../../../api/rateCard.go";
import { fetchCustomerLookup, useCustomerLookup } from "../../../api/useCustomerLookup";
import { ApiErrorAlert, formatDay, formatThbSatang as formatThb, todayKey } from "../shared";
import { VoidDialog } from "./VoidDialog";

// xlsx loads with the dialog, on its first open (developer-spec.md §10.11).
const RateImportDialog = dynamic(() => import("./RateImportDialog").then((m) => m.RateImportDialog), { ssr: false, loading: LazyDialogLoading });

const col = createColumnHelper<RateEntryDTO>();
const ALL = "all";

function AddRateDialog({ hubs, initialCustomerId, onClose }: { hubs: { code: string; label: string }[]; initialCustomerId: string; onClose: () => void }) {
    const { t } = useLanguage();
    const [customerId, setCustomerId] = useState(initialCustomerId === ALL_CUSTOMERS ? "" : initialCustomerId);
    const [hubId, setHubId] = useState("");
    const [destination, setDestination] = useState("");
    const [vehicleClass, setVehicleClass] = useState<string>("4WJ");
    const [rate, setRate] = useState("");
    const [distance, setDistance] = useState("");
    const [effectiveFrom, setEffectiveFrom] = useState(todayKey());
    const [category, setCategory] = useState<JobCategory>("PRIMARY");
    const [saving, setSaving] = useState(false);
    // ADR 0032: a band-step customer's card is the price at its base diesel band.
    const pricing = useQuery(fuelPricingQuery(customerId));
    const terms = pricing.data?.fuelPricing ?? null;
    const anchor = terms ? stepBandRange(0, terms.anchorBandLowerThb, terms.bandWidthThb) : null;
    const valid =
        customerId && hubId && destination.trim() && rate.trim() !== "" && Number(rate) >= 0 && effectiveFrom && !pricing.isFetching;
    const save = async () => {
        if (!valid) return;
        setSaving(true);
        try {
            const hub = hubs.find((h) => h.code === hubId);
            await createRateEntry({
                customerId,
                effectiveFromDateStr: effectiveFrom,
                hubId,
                rawHubName: hub ? `${hub.code} - ${hub.label}` : hubId,
                destinationCode: destination.trim().toUpperCase(),
                vehicleClass,
                rateThb: Number(rate),
                distanceKm: distance.trim() === "" ? null : Number(distance),
                jobCategory: category,
                priceBasis: terms ? "base" : "final",
            });
            onClose();
        } catch (e) {
            toast.error(`${t("accounting.rateCard.manualAdd.error")} ${apiErrorText(e, t)}`);
        } finally {
            setSaving(false);
        }
    };
    const destinations = [...hubs.map((h) => ({ code: h.code, label: `${h.code} - ${h.label}` })), ...Object.entries(SOC_DESTINATIONS).map(([code, label]) => ({ code, label: `${code} - ${label}` }))];
    return (
        <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
            <DialogContent className="sm:max-w-xl">
                <DialogHeader>
                    <DialogTitle>{t("accounting.rateCard.manualAdd.title")}</DialogTitle>
                </DialogHeader>
                <div className="grid grid-cols-2 gap-3">
                    <AccessibleField className="col-span-2 space-y-1" label={t("accounting.rateCard.table.customer")}>

                        <CustomerSearchSelect aria-label={t("accounting.rateCard.table.customer")} value={customerId} onValueChange={setCustomerId} className="w-full" />
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.table.hubId")}>

                        <Select value={hubId} onValueChange={setHubId}>
                            <SelectTrigger>
                                <SelectValue placeholder={t("accounting.rateCard.filterSourceSearchPlaceholder")} />
                            </SelectTrigger>
                            <SelectContent>
                                {hubs.map((h) => (
                                    <SelectItem key={h.code} value={h.code}>
                                        {h.code} - {h.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.table.destination")}>

                        <Select value={destination} onValueChange={setDestination}>
                            <SelectTrigger>
                                <SelectValue placeholder={t("accounting.rateCard.filterDestinationSearchPlaceholder")} />
                            </SelectTrigger>
                            <SelectContent>
                                {destinations.map((d) => (
                                    <SelectItem key={d.code} value={d.code}>
                                        {d.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.table.vehicleClass")}>

                        <Select value={vehicleClass} onValueChange={setVehicleClass}>
                            <SelectTrigger>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {TASK_TRUCK_TYPE_ENUM.map((v) => (
                                    <SelectItem key={v} value={v}>
                                        {v}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.jobCategory.label")}>

                        <Select value={category} onValueChange={(v) => setCategory(v === "SUPPLEMENTARY" ? "SUPPLEMENTARY" : "PRIMARY")}>
                            <SelectTrigger>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="PRIMARY">{t("accounting.rateCard.jobCategory.primary")}</SelectItem>
                                <SelectItem value="SUPPLEMENTARY">{t("accounting.rateCard.jobCategory.supplementary")}</SelectItem>
                            </SelectContent>
                        </Select>
                    </AccessibleField>
                    <AccessibleField
                        className="space-y-1"
                        label={
                            anchor
                                ? t("accounting.rateCard.bandStep.manualRateLabel", { lower: anchor.lowerThb.toFixed(2), upper: anchor.upperThb.toFixed(2) })
                                : t("accounting.rateCard.table.rateThb")
                        }
                    >

                        <Input type="number" step="any" min="0" value={rate} onChange={(e) => setRate(e.target.value)} />
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.table.distanceKm")}>

                        <Input type="number" step="any" min="0" value={distance} onChange={(e) => setDistance(e.target.value)} />
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.table.effectiveFrom")}>

                        <Input type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
                    </AccessibleField>
                </div>
                {!valid ? <p className="text-xs text-muted-foreground">{t("accounting.rateCard.manualAdd.invalid")}</p> : null}
                <DialogFooter>
                    <Button variant="outline" onClick={onClose} disabled={saving}>
                        {t("common.cancel")}
                    </Button>
                    <Button onClick={() => void save()} disabled={!valid || saving}>
                        {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                        {t("accounting.rateCard.manualAdd.button")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

export function EntriesTab({ customerId, canEdit }: { customerId: string; canEdit: boolean }) {
    const { t } = useLanguage();
    const client = useQueryClient();
    const entries = useInfiniteQuery(rateEntriesQuery(customerId));
    const hubsQuery = useQuery(hubPicksQuery);
    const [hub, setHub] = useState(ALL);
    const [dest, setDest] = useState(ALL);
    const [vehicleClass, setVehicleClass] = useState(ALL);
    const [q, setQ] = useState("");
    const [showVoided, setShowVoided] = useState(false);
    const [adding, setAdding] = useState(false);
    const [importOpen, setImportOpen] = useState(false);
    const [importMounted, setImportMounted] = useState(false);
    const [voiding, setVoiding] = useState<RateEntryDTO | null>(null);
    const [exporting, setExporting] = useState(false);

    const all = rateEntryRows(entries.data?.pages);
    const rows = useMemo(() => filterRateEntries(all, { hubId: hub, destinationCode: dest, vehicleClass, q, showVoided }), [all, hub, dest, vehicleClass, q, showVoided]);
    const { pageRows, pager } = useListPager(rows, entries, [customerId, hub, dest, vehicleClass, q, showVoided]);
    // The loaded rows' customers and the selected one (the export's file name), one cached query each.
    const customers = useCustomerLookup([customerId === ALL_CUSTOMERS ? null : customerId, ...all.map((r) => r.customerId)]);
    const hubs = useMemo(
        () =>
            (hubsQuery.data ?? [])
                .filter((h) => (h.stationType ?? "").toUpperCase() !== "SOC")
                .map((h) => ({ code: h.sourceId.toUpperCase(), label: hubLabel(h) }))
                .sort((a, b) => a.code.localeCompare(b.code)),
        [hubsQuery.data]
    );
    const hubName = useMemo(() => new Map(hubs.map((h) => [h.code, h.label])), [hubs]);
    const sourceOf = (r: RateEntryDTO) => r.rawHubName?.trim() || (hubName.get(r.hubId) ? `${r.hubId} - ${hubName.get(r.hubId)}` : r.hubId);
    const destinationOf = (code: string) => (SOC_DESTINATIONS as Record<string, string>)[code] ?? hubName.get(code) ?? code;
    const options = (pick: (r: RateEntryDTO) => string) => [...new Set(all.map(pick))].filter(Boolean).sort();

    const exportRows = async () => {
        setExporting(true);
        try {
            // Every row's customer resolved before the file is written (a code, never a pending "…").
            const names = await fetchCustomerLookup(client, [customerId === ALL_CUSTOMERS ? null : customerId, ...rows.map((r) => r.customerId)]);
            const XLSX = await import("xlsx");
            const sheet = XLSX.utils.json_to_sheet(
                rows.map((r) => ({
                    [t("accounting.rateCard.export.customerCode")]: names.get(r.customerId)?.code ?? r.customerId,
                    [t("accounting.rateCard.export.hubName")]: sourceOf(r),
                    [t("accounting.rateCard.table.destination")]: r.destinationCode,
                    [t("accounting.rateCard.export.destinationName")]: destinationOf(r.destinationCode),
                    [t("accounting.rateCard.table.vehicleClass")]: r.vehicleClass,
                    [t("accounting.rateCard.jobCategory.label")]: r.jobCategory,
                    [t("accounting.rateCard.table.rateThb")]: r.rateThb,
                    [t("accounting.rateCard.table.distanceKm")]: r.distanceKm ?? "",
                    [t("accounting.rateCard.table.effectiveFrom")]: r.effectiveFromDateStr,
                    [t("accounting.rateCard.table.importId")]: r.importId,
                }))
            );
            const wb = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(wb, sheet, "rate_card");
            XLSX.writeFile(wb, `rate_card_${customerId === ALL_CUSTOMERS ? "all" : (names.get(customerId)?.code ?? customerId)}.xlsx`);
        } catch (e) {
            toast.error(apiErrorText(e, t));
        } finally {
            setExporting(false);
        }
    };

    const columns = useMemo(
        () => [
            ...(customerId === ALL_CUSTOMERS
                ? [col.display({ id: "customer", header: () => t("accounting.rateCard.table.customer"), cell: ({ row: { original: r } }) => customers.label(r.customerId), meta: { cellClassName: "text-xs" } })]
                : []),
            col.display({ id: "source", header: () => t("accounting.rateCard.table.hubId"), cell: ({ row: { original: r } }) => sourceOf(r), meta: { cellClassName: "text-xs" } }),
            col.display({
                id: "destination",
                header: () => t("accounting.rateCard.table.destination"),
                cell: ({ row: { original: r } }) => (
                    <span>
                        <span className="font-mono">{r.destinationCode}</span>
                        <span className="block text-muted-foreground">{destinationOf(r.destinationCode)}</span>
                    </span>
                ),
                meta: { cellClassName: "text-xs" },
            }),
            col.accessor("vehicleClass", { header: () => t("accounting.rateCard.table.vehicleClass"), cell: (c) => <Badge variant="outline">{c.getValue()}</Badge> }),
            col.accessor("jobCategory", {
                header: () => t("accounting.rateCard.jobCategory.label"),
                cell: (c) => (c.getValue() === "SUPPLEMENTARY" ? t("accounting.rateCard.jobCategory.supplementary") : t("accounting.rateCard.jobCategory.primary")),
                meta: { cellClassName: "text-xs" },
            }),
            col.accessor("rateThb", {
                header: () => t("accounting.rateCard.table.rateThb"),
                cell: (c) => (
                    <>
                        {formatThb(c.getValue())}
                        {c.row.original.priceBasis === "base" ? (
                            <Badge variant="outline" className="ml-1 px-1 py-0 text-xs" title={t("accounting.rateCard.bandStep.basisBadgeTitle")}>
                                {t("accounting.rateCard.bandStep.basisBadge")}
                            </Badge>
                        ) : null}
                    </>
                ),
                meta: { headerClassName: "text-right", cellClassName: "text-right font-mono" },
            }),
            col.accessor("distanceKm", { header: () => t("accounting.rateCard.table.distanceKm"), cell: (c) => c.getValue() ?? "—", meta: { headerClassName: "text-right", cellClassName: "text-right text-xs" } }),
            col.accessor("effectiveFromDateStr", { header: () => t("accounting.rateCard.table.effectiveFrom"), cell: (c) => formatDay(c.getValue()), meta: { cellClassName: "whitespace-nowrap text-xs" } }),
            col.accessor("importId", { header: () => t("accounting.rateCard.table.importId"), meta: { cellClassName: "max-w-[140px] truncate font-mono text-xs" } }),
            col.display({
                id: "status",
                header: () => "",
                cell: ({ row: { original: r } }) =>
                    r.voided ? (
                        <Badge variant="destructive" title={r.voidedReason ?? undefined}>
                            {t("accounting.rateCard.void.badge")}
                        </Badge>
                    ) : canEdit ? (
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setVoiding(r)}>
                            <Ban className="mr-1 h-3 w-3" />
                            {t("accounting.rateCard.void.action")}
                        </Button>
                    ) : null,
            }),
        ],
        // sourceOf / destinationOf read hubName.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [t, customerId, customers, hubName, canEdit]
    );

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-end gap-3">
                <AccessibleField className="space-y-1" label={t("accounting.rateCard.filterSource")} labelClassName="text-xs">

                    <Select value={hub} onValueChange={setHub}>
                        <SelectTrigger className="w-48">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL}>{t("accounting.filter.all")}</SelectItem>
                            {options((r) => r.hubId).map((h) => (
                                <SelectItem key={h} value={h}>
                                    {h} {hubName.get(h) ? `- ${hubName.get(h)}` : ""}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </AccessibleField>
                <AccessibleField className="space-y-1" label={t("accounting.rateCard.filterDestination")} labelClassName="text-xs">

                    <Select value={dest} onValueChange={setDest}>
                        <SelectTrigger className="w-48">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL}>{t("accounting.filter.all")}</SelectItem>
                            {options((r) => r.destinationCode).map((d) => (
                                <SelectItem key={d} value={d}>
                                    {d} - {destinationOf(d)}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </AccessibleField>
                <AccessibleField className="space-y-1" label={t("accounting.rateCard.filterVehicleClass")} labelClassName="text-xs">

                    <Select value={vehicleClass} onValueChange={setVehicleClass}>
                        <SelectTrigger className="w-32">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL}>{t("accounting.filter.all")}</SelectItem>
                            {options((r) => r.vehicleClass).map((v) => (
                                <SelectItem key={v} value={v}>
                                    {v}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </AccessibleField>
                <AccessibleField className="space-y-1" label={t("accounting.rateCard.filterSearch")} labelClassName="text-xs">

                    <Input className="w-64" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("accounting.rateCard.filterSearchPlaceholder")} />
                </AccessibleField>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox checked={showVoided} onCheckedChange={(v) => setShowVoided(v === true)} />
                    {t("accounting.go.rateCard.showVoided")}
                </label>
                <div className="ml-auto flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => void exportRows()} disabled={exporting || rows.length === 0}>
                        {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
                        {t("accounting.rateCard.exportData")}
                    </Button>
                    {canEdit ? (
                        <>
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                    setImportMounted(true);
                                    setImportOpen(true);
                                }}
                            >
                                <Upload className="mr-2 h-4 w-4" />
                                {t("accounting.rateCard.importButton")}
                            </Button>
                            <Button size="sm" onClick={() => setAdding(true)}>
                                <Plus className="mr-2 h-4 w-4" />
                                {t("accounting.rateCard.manualAdd.button")}
                            </Button>
                        </>
                    ) : null}
                </div>
            </div>
            <p className="text-xs text-muted-foreground">{t("accounting.go.rateCard.loadedHint", { shown: rows.length, loaded: all.length })}</p>
            <ApiErrorAlert error={entries.error} />
            <VirtualTable
                data={pageRows}
                columns={columns}
                getRowId={(r) => r.id}
                aria-label={t("accounting.rateCard.title")}
                loading={entries.isPending}
                error={entries.isError}
                emptyState={<p className="py-8 text-center text-sm text-muted-foreground">{t("accounting.rateCard.noEntries")}</p>}
                resetScrollKey={customerId}
            />
            <ListPager {...pager} />
            {adding ? <AddRateDialog hubs={hubs} initialCustomerId={customerId} onClose={() => setAdding(false)} /> : null}
            {importMounted ? (
                <RateImportDialog
                    open={importOpen}
                    onOpenChange={setImportOpen}
                    knownHubIds={hubs.map((h) => h.code)}
                    initialCustomerId={customerId === ALL_CUSTOMERS ? undefined : customerId}
                />
            ) : null}
            {voiding ? (
                <VoidDialog
                    label={`${sourceOf(voiding)} → ${voiding.destinationCode} · ${voiding.vehicleClass} · ${formatThb(voiding.rateThb)} · ${voiding.effectiveFromDateStr}`}
                    onVoid={(reason) => voidRateEntry(voiding, reason)}
                    onClose={() => setVoiding(null)}
                />
            ) : null}
        </div>
    );
}
