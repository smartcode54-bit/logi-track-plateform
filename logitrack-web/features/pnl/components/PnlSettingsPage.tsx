"use client";

// P&L settings (ADR 0031 §3/§5/§6/§8): the per-unit rates and the fixed-cost list, append-only over Go
// (`./../api/pnlSettings.ts`). The route is gated by accounting:manage_pnl_settings; Go checks every write again.
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { useLanguage } from "@/context/language";
import { useCan, useMe } from "@/features/auth/api/useMe";
import { activeCompConfigQuery } from "@/features/driver-compensation/api/compConfig.go";
import { apiErrorText } from "@/lib/apiError";
import { QUERY_POLICY, queryKeys } from "@/lib/queryKeys";
import type { PnlFixedCostParsed, PnlRateInput } from "@/validate/pnlSettingsSchema";
import {
    addPnlFixedCostVersion,
    addPnlRate,
    listOwnTrucks,
    listPnlFixedCosts,
    listPnlRates,
    voidPnlFixedCostVersion,
    voidPnlRate,
} from "../api/pnlSettings";
import { PnlFixedCostSettings } from "./PnlFixedCostSettings";
import { PnlRateSettings, type PayrollReminder } from "./PnlRateSettings";

export function PnlSettingsPage() {
    const { t } = useLanguage();
    const tenantId = useMe((me) => me?.tenant?.id ?? null).data ?? null;
    // The payroll rates beside the P&L rates (ADR 0031 follow-up): a reminder only, read when the user may.
    const canReadPayroll = useCan("hr:manage_payroll").allowed;
    const rates = useQuery({ queryKey: queryKeys.pnl.rates(), queryFn: ({ signal }) => listPnlRates(signal), ...QUERY_POLICY.masterData });
    const fixed = useQuery({
        queryKey: queryKeys.pnl.fixedCosts(),
        queryFn: ({ signal }) => listPnlFixedCosts(signal),
        ...QUERY_POLICY.masterData,
    });
    const trucks = useQuery({
        queryKey: queryKeys.trucks.list({ view: "pnl", tenantId }),
        queryFn: ({ signal }) => listOwnTrucks(tenantId as string, signal),
        enabled: tenantId !== null,
        ...QUERY_POLICY.entity,
    });
    const payrollQ = useQuery({ ...activeCompConfigQuery, enabled: canReadPayroll });
    const cfg = payrollQ.data;
    const payroll: PayrollReminder | null = cfg
        ? { weekdayRateThb: cfg.weekdayRateThb, holidayRateThb: cfg.holidayRateThb, helperDayRateThb: cfg.helperDayRateThb }
        : null;

    const run = async (fn: () => Promise<unknown>) => {
        try {
            await fn();
            toast.success(t("pnl.settings.saved"));
        } catch (e) {
            toast.error(`${t("pnl.settings.saveFailed")}: ${apiErrorText(e, t)}`);
            throw e;
        }
    };
    const loading = rates.isPending || fixed.isPending || (tenantId !== null && trucks.isPending);
    const error = rates.error ?? fixed.error ?? trucks.error;

    return (
        <div className="flex flex-col gap-section">
            <PageHeader
                title={t("pnl.settings.title")}
                description={t("pnl.settings.subtitle")}
                back={{ href: "/app/accounting/pnl", label: t("pnl.title") }}
            />
            {loading ? (
                <div className="flex justify-center py-16" aria-busy="true">
                    <Loader2 aria-hidden className="h-8 w-8 animate-spin text-muted-foreground" />
                </div>
            ) : error ? (
                <Card className="border-destructive">
                    <CardContent className="pt-6 text-sm text-destructive">{apiErrorText(error, t)}</CardContent>
                </Card>
            ) : (
                <>
                    <PnlRateSettings
                        rates={rates.data ?? []}
                        payroll={payroll}
                        onAdd={(input: PnlRateInput) => run(() => addPnlRate(input))}
                        onVoid={(id, reason) => run(() => voidPnlRate(id, reason))}
                    />
                    <PnlFixedCostSettings
                        versions={fixed.data ?? []}
                        trucks={trucks.data ?? []}
                        onSave={(values: PnlFixedCostParsed, itemId?: string) => run(() => addPnlFixedCostVersion(values, itemId))}
                        onVoid={(id, reason) => run(() => voidPnlFixedCostVersion(id, reason))}
                    />
                </>
            )}
        </div>
    );
}
