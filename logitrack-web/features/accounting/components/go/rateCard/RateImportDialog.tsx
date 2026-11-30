"use client";

import { Field as AccessibleField } from "@/features/accounting/components/go/shared";

/**
 * Rate-card import over Go (T42; `POST /v1/billing/rate-entries/import`, Appendix B §B.2.14): the sheet
 * is read in the browser with `xlsx`, loaded on the first file pick (developer-spec.md §10.11), in the
 * layout of the template (column A the source `CODE - name`, C the destination code, D the rate, E the
 * distance); every row of one import shares the customer, the effective date and the job category, and
 * Go writes them as one round (`importId`). Rows with an unknown source or a bad number are skipped and
 * listed. Only `['rateCard','entries',customer]` is refetched afterwards.
 *
 * A customer priced by fuel band steps (ADR 0032, `['rateCard','fuelPricing',cust]`) imports BASE prices: the
 * template's price column is the base price, and a band-matrix sheet (CJSF `เรทน้ำมันเขต 03 WRT.xlsx`) is read
 * by `parseRateMatrixSheet` — the anchor column is the base price as the sheet displays it, every other column is
 * re-derived and checked, and a mismatch or a conflicting duplicate blocks the import. All rows of a matrix run
 * from one origin the admin picks.
 */
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Upload } from "lucide-react";

import { useLanguage } from "@/context/language";
import { apiErrorText } from "@/lib/apiError";
import { CustomerSearchSelect } from "@/components/entity-pickers";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { stepBandRange, type FuelBandStepParams } from "@/lib/billingCompute";
import { fuelPricingQuery, importRateEntries, type JobCategory, type RateRowInput } from "../../../api/rateCard.go";
import { isRateMatrixSheet, parseRateMatrixSheet, type ParsedRateMatrix } from "../../../utils/cjsfRateMatrix";
import { todayKey } from "../shared";

/** The origin offered for a matrix sheet: its own "SPK / 999001" is not a code here. */
const DEFAULT_MATRIX_ORIGIN_HUB = "SPK-GW";

type T = (k: string, p?: Record<string, string | number>) => string;

/** The warnings of a matrix sheet, as text. */
function matrixWarnings(m: ParsedRateMatrix, t: T): string[] {
    return m.warnings.map((w) =>
        w.kind === "missingDestination"
            ? t("accounting.rateCard.import.matrixWarnMissingDestination", { row: w.sheetRow })
            : w.kind === "invalidDestination"
              ? t("accounting.rateCard.import.matrixWarnInvalidDestination", { row: w.sheetRow, value: w.value })
              : t("accounting.rateCard.import.matrixWarnMissingBase", { row: w.sheetRow })
    );
}

/** A band-matrix sheet read and checked, with what blocks its import. */
function MatrixSummary({ matrix, terms, origin, onOrigin, hubs, disabled }: {
    matrix: ParsedRateMatrix;
    terms: FuelBandStepParams;
    origin: string;
    onOrigin: (v: string) => void;
    hubs: string[];
    disabled: boolean;
}) {
    const { t } = useLanguage();
    const anchor = stepBandRange(0, terms.anchorBandLowerThb, terms.bandWidthThb);
    const blocked = matrix.mismatches.length > 0 || matrix.conflicts.length > 0;
    return (
        <div className="space-y-3 rounded-md border bg-muted/40 p-3 text-sm">
            <p className="font-medium">
                {t("accounting.rateCard.import.matrixDetected", { anchor: anchor ? `${anchor.lowerThb.toFixed(2)}–${anchor.upperThb.toFixed(2)}` : "" })}
            </p>
            <AccessibleField className="space-y-1" label={t("accounting.rateCard.import.matrixOrigin")}>
                <Select value={origin} onValueChange={onOrigin} disabled={disabled}>
                    <SelectTrigger>
                        <SelectValue placeholder={t("accounting.rateCard.import.matrixOriginPlaceholder")} />
                    </SelectTrigger>
                    <SelectContent position="popper">
                        {hubs.map((h) => (
                            <SelectItem key={h} value={h}>
                                {h}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </AccessibleField>
            <p className="text-xs text-muted-foreground">
                {t("accounting.rateCard.import.matrixSummary", { rows: matrix.rows.length, merged: matrix.mergedDuplicates, bands: matrix.bandColumns.length })}
            </p>
            {!blocked ? (
                <p className="text-xs text-success">
                    {t("accounting.rateCard.import.matrixVerified", { pct: String(terms.stepBasisPoints / 100), roundTo: String(terms.roundToThb) })}
                </p>
            ) : null}
            {matrix.displayedBases.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                    {t("accounting.rateCard.import.matrixDisplayedBase", {
                        count: matrix.displayedBases.length,
                        examples: Array.from(new Set(matrix.displayedBases.map((d) => `${d.cellThb.toLocaleString()} → ${d.displayedThb.toLocaleString()}`))).join(", "),
                    })}
                </p>
            ) : null}
            {matrix.rows.length > 0 ? (
                <div className="max-h-40 overflow-auto rounded border bg-background">
                    <table className="w-full text-xs">
                        <tbody>
                            {matrix.rows.map((r) => (
                                <tr key={`${r.destinationCode}-${r.vehicleClass}`} className="border-b last:border-0">
                                    <td className="px-2 py-1 font-mono">{r.destinationCode}</td>
                                    <td className="px-2 py-1">{r.destinationName}</td>
                                    <td className="px-2 py-1">{r.vehicleClass}</td>
                                    <td className="px-2 py-1 text-right">{r.baseRateThb.toLocaleString()}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : null}
            {matrix.mismatches.length > 0 ? (
                <Alert variant="destructive"><AlertDescription>
                    <p className="font-medium">{t("accounting.rateCard.import.matrixMismatches", { count: matrix.mismatches.length })}</p>
                    <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto text-xs">
                        {matrix.mismatches.slice(0, 30).map((m) => (
                            <li key={`${m.sheetRow}-${m.header}`}>
                                {t("accounting.rateCard.import.matrixMismatchRow", {
                                    row: m.sheetRow, dest: m.destinationCode, band: m.header,
                                    sheet: m.sheetThb.toLocaleString(), computed: m.computedThb.toLocaleString(),
                                })}
                            </li>
                        ))}
                    </ul>
                </AlertDescription></Alert>
            ) : null}
            {matrix.conflicts.length > 0 ? (
                <Alert variant="destructive"><AlertDescription>
                    <p className="font-medium">{t("accounting.rateCard.import.matrixConflicts", { count: matrix.conflicts.length })}</p>
                    <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto text-xs">
                        {matrix.conflicts.map((c) => (
                            <li key={`${c.destinationCode}-${c.vehicleClass}`}>
                                {t("accounting.rateCard.import.matrixConflictRow", {
                                    dest: c.destinationCode, vehicle: c.vehicleClass, rows: c.sheetRows.join(", "),
                                    prices: c.pricesThb.map((p) => p.toLocaleString()).join(" / "),
                                })}
                            </li>
                        ))}
                    </ul>
                </AlertDescription></Alert>
            ) : null}
        </div>
    );
}

function num(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "string") return null;
    const s = value.replace(/,/g, "").trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

export interface ParsedRateSheet {
    rows: RateRowInput[];
    warnings: { key: string; params: Record<string, string | number> }[];
}

/** The rows of a template sheet (row 1 is the header), the legacy importer's rules. */
export function parseRateSheet(raw: unknown[][], knownHubs: Set<string>): ParsedRateSheet {
    const rows: RateRowInput[] = [];
    const warnings: ParsedRateSheet["warnings"] = [];
    for (let i = 1; i < raw.length; i++) {
        const r = raw[i] ?? [];
        const rawHubName = String(r[0] ?? "").trim();
        const destinationCode = String(r[2] ?? "").trim().toUpperCase();
        const rate = num(r[3]);
        const distance = num(r[4]);
        if (!rawHubName && !destinationCode && rate == null) continue;
        const hubId = rawHubName.split(" - ")[0].trim().toUpperCase();
        if (!hubId) warnings.push({ key: "accounting.rateCard.import.warningMissingHub", params: { row: i + 1 } });
        else if (!knownHubs.has(hubId)) warnings.push({ key: "accounting.rateCard.import.warningUnknownHub", params: { row: i + 1, hubId } });
        else if (!destinationCode) warnings.push({ key: "accounting.rateCard.import.warningMissingDestination", params: { row: i + 1 } });
        else if (rate == null) warnings.push({ key: "accounting.rateCard.import.warningInvalidRate", params: { row: i + 1 } });
        else rows.push({ hubId, rawHubName, destinationCode, vehicleClass: "4WJ", rateThb: rate, distanceKm: distance ?? undefined });
    }
    return { rows, warnings };
}

export function RateImportDialog({
    open,
    onOpenChange,
    knownHubIds,
    initialCustomerId,
}: {
    open: boolean;
    onOpenChange: (o: boolean) => void;
    knownHubIds: string[];
    initialCustomerId?: string;
}) {
    const { t } = useLanguage();
    const [customerId, setCustomerId] = useState(initialCustomerId ?? "");
    const [effectiveFrom, setEffectiveFrom] = useState(todayKey());
    const [category, setCategory] = useState<JobCategory>("PRIMARY");
    const [parsed, setParsed] = useState<ParsedRateSheet | null>(null);
    const [matrix, setMatrix] = useState<ParsedRateMatrix | null>(null);
    const [origin, setOrigin] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const known = useMemo(() => new Set(knownHubIds.map((h) => h.toUpperCase())), [knownHubIds]);
    // ADR 0032: a band-step customer's file holds BASE prices.
    const pricing = useQuery(fuelPricingQuery(customerId));
    const terms = pricing.data?.fuelPricing ?? null;
    const anchor = terms ? stepBandRange(0, terms.anchorBandLowerThb, terms.bandWidthThb) : null;
    const rows: RateRowInput[] = matrix
        ? matrix.rows.map((r) => ({ hubId: origin, rawHubName: origin, destinationCode: r.destinationCode, vehicleClass: r.vehicleClass, rateThb: r.baseRateThb }))
        : (parsed?.rows ?? []);
    const blocked = matrix != null && (matrix.mismatches.length > 0 || matrix.conflicts.length > 0 || !origin);
    const canImport = !!customerId && rows.length > 0 && !blocked && !saving && !pricing.isFetching;

    const reset = () => {
        setParsed(null);
        setMatrix(null);
        setError(null);
    };
    const parse = async (file: File) => {
        reset();
        try {
            const XLSX = await import("xlsx");
            const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
            const sheet = wb.SheetNames[0] ? wb.Sheets[wb.SheetNames[0]] : undefined;
            const raw = sheet ? (XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }) as unknown[][]) : [];
            if (raw.length < 2) return setError(t("accounting.rateCard.import.emptySheet"));
            if (terms && sheet && isRateMatrixSheet(raw)) {
                // Prices as the customer's sheet shows them (922.5 formatted `#,##0` is 923).
                const display = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: false }) as unknown[][];
                const m = parseRateMatrixSheet(raw, terms, display);
                if (!m) {
                    return setError(t("accounting.rateCard.import.matrixNoAnchor", { lower: anchor?.lowerThb.toFixed(2) ?? "", upper: anchor?.upperThb.toFixed(2) ?? "" }));
                }
                if (m.rows.length === 0) setError(t("accounting.rateCard.import.noValidRows"));
                setMatrix(m);
                setOrigin((prev) => prev || (known.has(DEFAULT_MATRIX_ORIGIN_HUB) ? DEFAULT_MATRIX_ORIGIN_HUB : ""));
                return;
            }
            const out = parseRateSheet(raw, known);
            if (out.rows.length === 0) setError(t("accounting.rateCard.import.noValidRows"));
            setParsed(out);
        } catch {
            setError(t("accounting.rateCard.import.parseError"));
        }
    };
    const submit = async () => {
        if (!canImport) return;
        setSaving(true);
        setError(null);
        try {
            await importRateEntries({
                customerId,
                effectiveFromDateStr: effectiveFrom,
                priceBasis: terms ? "base" : "final",
                rows: rows.map((r) => ({ ...r, jobCategory: category })),
            });
            reset();
            onOpenChange(false);
        } catch (e) {
            setError(`${t("accounting.rateCard.import.pushError")} ${apiErrorText(e, t)}`);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(o) => {
                if (saving) return;
                onOpenChange(o);
                if (!o) reset();
            }}
        >
            <DialogContent className="sm:max-w-2xl">
                <DialogHeader>
                    <DialogTitle>{t("accounting.rateCard.import.title")}</DialogTitle>
                    <DialogDescription>{t("accounting.rateCard.import.validationHint")}</DialogDescription>
                </DialogHeader>
                <div className="grid gap-4 sm:grid-cols-3">
                    <AccessibleField className="space-y-1 sm:col-span-3" label={t("accounting.rateCard.import.selectCustomer")}>

                        <CustomerSearchSelect
                            aria-label={t("accounting.rateCard.import.selectCustomer")}
                            value={customerId}
                            onValueChange={(v) => {
                                // A parsed sheet was read under the previous customer's pricing.
                                setCustomerId(v);
                                reset();
                            }}
                            placeholder={t("accounting.rateCard.import.selectCustomerPlaceholder")}
                            className="w-full"
                        />
                    </AccessibleField>
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.table.effectiveFrom")}>

                        <Input type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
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
                    <AccessibleField className="space-y-1" label={t("accounting.rateCard.import.clickUpload")}>

                        <Input
                            type="file"
                            accept=".xlsx,.xls"
                            disabled={!customerId || saving || pricing.isFetching}
                            onChange={(e) => {
                                const f = e.target.files?.[0];
                                if (f) void parse(f);
                            }}
                        />
                    </AccessibleField>
                </div>
                {terms && anchor ? (
                    <p className="text-xs text-muted-foreground">
                        {t("accounting.rateCard.import.basePriceNote", { lower: anchor.lowerThb.toFixed(2), upper: anchor.upperThb.toFixed(2) })}
                    </p>
                ) : null}
                {matrix && terms ? (
                    <MatrixSummary matrix={matrix} terms={terms} origin={origin} onOrigin={setOrigin} hubs={[...known].sort()} disabled={saving} />
                ) : null}
                {matrix && matrix.warnings.length > 0 ? (
                    <Alert variant="warning"><AlertDescription>
                        <ul className="max-h-32 space-y-0.5 overflow-auto text-xs">
                            {matrixWarnings(matrix, t).slice(0, 20).map((w, i) => (
                                <li key={i}>{w}</li>
                            ))}
                        </ul>
                    </AlertDescription></Alert>
                ) : null}
                {error ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p> : null}
                {!matrix && parsed && parsed.rows.length > 0 ? (
                    <p className="rounded-md border px-3 py-2 text-sm">{t("accounting.rateCard.import.rowsReady", { count: parsed.rows.length })}</p>
                ) : null}
                {parsed && parsed.warnings.length > 0 ? (
                    <Alert variant="warning"><AlertDescription>
                        <p className="font-medium">{t("accounting.rateCard.import.warnings", { count: parsed.warnings.length })}</p>
                        <ul className="mt-1 max-h-32 space-y-0.5 overflow-auto text-xs">
                            {parsed.warnings.slice(0, 20).map((w, i) => (
                                <li key={i}>{t(w.key, w.params)}</li>
                            ))}
                        </ul>
                    </AlertDescription></Alert>
                ) : null}
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                        {t("accounting.rateCard.import.cancel")}
                    </Button>
                    <Button onClick={() => void submit()} disabled={!canImport}>
                        {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
                        {saving ? t("accounting.rateCard.import.uploading") : t("accounting.rateCard.import.upload")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
