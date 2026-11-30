"use client";

// P&L settings (ADR 0031): its own chunk; the route is gated by accounting:manage_pnl_settings (proxy.ts).
import dynamic from "next/dynamic";

import { PageLoading } from "@/features/platform/components/PageLoading";

const GoPage = dynamic(() => import("@/features/pnl/components/PnlSettingsPage").then((m) => m.PnlSettingsPage), {
    loading: () => <PageLoading />,
});

export default function PnlSettingsRoute() {
    return <GoPage />;
}
