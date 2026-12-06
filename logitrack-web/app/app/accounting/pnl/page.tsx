"use client";

// Accounting -> P&L (ADR 0031): the page is its own chunk; the route is gated by accounting:view_pnl (proxy.ts) and
// Go authorises GET /v1/pnl/sources again.
import dynamic from "next/dynamic";

import { PageLoading } from "@/features/platform/components/PageLoading";

const GoPage = dynamic(() => import("@/features/pnl/components/PnlPage").then((m) => m.PnlPage), { loading: () => <PageLoading /> });

export default function PnlRoute() {
    return <GoPage />;
}
