"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { computePnlYear, type PnlYear } from "@/lib/pnl/year";
import { pnlSourcesQuery } from "../api/pnlSources";

/** January → `lastMonth` of `year` in one request, each month computed live like the month view. */
export function usePnlYear(year: number, lastMonth: number) {
    const q = useQuery(pnlSourcesQuery(year, 1, lastMonth));
    const sources = q.data ?? null;
    const result: PnlYear | null = useMemo(
        () => (sources ? computePnlYear({ ...sources.inputs, now: new Date() }, lastMonth) : null),
        [sources, lastMonth],
    );
    return { result, loading: q.isFetching, error: q.error, reload: () => void q.refetch() };
}
