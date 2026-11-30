"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { computePnl, type PnlResult } from "@/lib/pnlCompute";
import { pnlSourcesQuery } from "../api/pnlSources";

/** Load one P&L month from Go and compute it live (ADR 0031 §9 — nothing is stored). */
export function usePnlMonth(year: number, month: number) {
    const q = useQuery(pnlSourcesQuery(year, month, month));
    const sources = q.data ?? null;
    const result: PnlResult | null = useMemo(
        () => (sources ? computePnl({ ...sources.inputs, now: new Date() }) : null),
        [sources],
    );
    return { result, sources, loading: q.isFetching, error: q.error, reload: () => void q.refetch() };
}
