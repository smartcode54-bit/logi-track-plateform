"use client";

// The per-trip P&L (ADR 0031): one month computed live in the browser from GET /v1/pnl/sources (lib/pnlCompute.ts;
// nothing is stored), its year view, the trip / lane / truck tables and the HTML what-if export.
import { useState } from "react";
import Link from "next/link";
import { Download, Loader2, RefreshCw, Settings } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useLanguage } from "@/context/language";
import { useCan } from "@/features/auth/api/useMe";
import { apiErrorText } from "@/lib/apiError";
import { PnlLaneTable } from "./PnlLaneTable";
import { PnlMonthStatement } from "./PnlMonthStatement";
import { PnlTripTable } from "./PnlTripTable";
import { PnlTruckTable } from "./PnlTruckTable";
import { PnlWarningsPanel } from "./PnlWarningsPanel";
import { PnlYearView } from "./PnlYearView";
import { usePnlMonth } from "../hooks/usePnlMonth";
import { fmtThb, monthOptions } from "../utils/format";
import { downloadPnlHtml } from "../utils/pnlHtml";

const MONTHS = monthOptions();

export function PnlPage() {
    const { t, language } = useLanguage();
    const canManage = useCan("accounting:manage_pnl_settings").allowed;
    const [monthValue, setMonthValue] = useState(MONTHS[0].value);
    const [tab, setTab] = useState("month");
    const selected = MONTHS.find((m) => m.value === monthValue) ?? MONTHS[0];
    const { result, sources, loading, error, reload } = usePnlMonth(selected.year, selected.month);
    const hasRates = (sources?.inputs.rates ?? []).some((r) => !r.voided);

    const onExport = () => {
        if (!result || !sources) return;
        try {
            downloadPnlHtml({
                result,
                hubLabels: sources.hubLabels,
                rates: sources.inputs.rates,
                fixedCosts: sources.inputs.fixedCosts,
                t,
                language,
            });
        } catch (e) {
            console.error("P&L export failed", e);
            toast.error(t("pnl.exportFailed"));
        }
    };

    return (
        <div className="flex flex-col gap-section">
            <PageHeader
                title={t("nav.pnl")}
                description={t("pnl.subtitle")}
                actions={
                    <>
                        <Select value={monthValue} onValueChange={setMonthValue}>
                            <SelectTrigger className="w-[140px]" aria-label={t("pnl.tabs.month")}>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {MONTHS.map((m) => (
                                    <SelectItem key={m.value} value={m.value}>{m.value}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button variant="outline" onClick={reload} disabled={loading}>
                            {loading ? <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw aria-hidden className="mr-2 h-4 w-4" />}
                            {t("pnl.reload")}
                        </Button>
                        <Button variant="outline" onClick={onExport} disabled={!result || loading}>
                            <Download aria-hidden className="mr-2 h-4 w-4" />
                            {t("pnl.export")}
                        </Button>
                        {canManage && (
                            <Button asChild variant="outline">
                                <Link href="/app/accounting/pnl/settings">
                                    <Settings aria-hidden className="mr-2 h-4 w-4" />
                                    {t("pnl.settings.title")}
                                </Link>
                            </Button>
                        )}
                    </>
                }
            />

            {loading && !result ? (
                <div className="flex justify-center py-16">
                    <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
                </div>
            ) : error ? (
                <Card className="border-destructive">
                    <CardContent className="pt-6 text-sm text-destructive">
                        {apiErrorText(error, t)}
                    </CardContent>
                </Card>
            ) : result && sources ? (
                <>
                    {!hasRates && (
                        <Card className="border-destructive">
                            <CardContent className="pt-6 text-sm flex items-center justify-between gap-3 flex-wrap">
                                <span className="text-destructive font-medium">{t("pnl.banner.noSettings")}</span>
                                {canManage && (
                                    <Button asChild size="sm">
                                        <Link href="/app/accounting/pnl/settings">{t("pnl.settings.title")}</Link>
                                    </Button>
                                )}
                            </CardContent>
                        </Card>
                    )}
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                        <Kpi label={t("pnl.kpi.revenue")} value={fmtThb(result.statement.revenueThb)} />
                        <Kpi label={t("pnl.kpi.contribution")} value={fmtThb(result.statement.contributionThb)} />
                        <Kpi label={t("pnl.kpi.operatingProfit")} value={fmtThb(result.statement.operatingProfitThb)} negative={result.statement.operatingProfitThb < 0} />
                        <Kpi
                            label={t("pnl.kpi.breakEven")}
                            value={result.breakEven.primaryTrips === null ? "—" : `${result.breakEven.actualTrips} / ${result.breakEven.primaryTrips}`}
                        />
                    </div>
                    <PnlWarningsPanel result={result} />
                    <Tabs value={tab} onValueChange={setTab}>
                        <TabsList>
                            <TabsTrigger value="month">{t("pnl.tabs.month")}</TabsTrigger>
                            <TabsTrigger value="year">{t("pnl.tabs.year")}</TabsTrigger>
                            <TabsTrigger value="trips">{t("pnl.tabs.trips")}</TabsTrigger>
                            <TabsTrigger value="lanes">{t("pnl.tabs.lanes")}</TabsTrigger>
                            <TabsTrigger value="trucks">{t("pnl.tabs.trucks")}</TabsTrigger>
                        </TabsList>
                        <TabsContent value="month" className="mt-4">
                            <PnlMonthStatement result={result} />
                        </TabsContent>
                        <TabsContent value="year" className="mt-4">
                            {/* Loaded only when opened — a year is ~12× the reads of a month. */}
                            {tab === "year" && <PnlYearView />}
                        </TabsContent>
                        <TabsContent value="trips" className="mt-4">
                            <PnlTripTable result={result} hubLabels={sources.hubLabels} />
                        </TabsContent>
                        <TabsContent value="lanes" className="mt-4">
                            <PnlLaneTable result={result} hubLabels={sources.hubLabels} />
                        </TabsContent>
                        <TabsContent value="trucks" className="mt-4">
                            <PnlTruckTable result={result} />
                        </TabsContent>
                    </Tabs>
                </>
            ) : null}
        </div>
    );
}

function Kpi({ label, value, negative }: { label: string; value: string; negative?: boolean }) {
    return (
        <Card>
            <CardContent className="pt-4">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className={`text-xl font-bold tabular-nums ${negative ? "text-destructive" : ""}`}>{value}</p>
            </CardContent>
        </Card>
    );
}
