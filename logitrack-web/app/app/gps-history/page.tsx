"use client";

// GPS route history: `GET /v1/gps/tracks` over Go (spec gps-route-history, ADR 0034; `fleet:view_gps_history`). The page
// is its own chunk; the selection lives in the URL, so it renders inside Suspense.
import { Suspense } from "react";
import dynamic from "next/dynamic";

import { PageLoading } from "@/features/platform/components/PageLoading";

const GoPage = dynamic(() => import("@/features/gps-history/components/GpsHistoryPage").then((m) => m.GpsHistoryPage), { loading: () => <PageLoading /> });

export default function GpsHistoryRoute() {
    return (
        <Suspense fallback={<PageLoading />}>
            <GoPage />
        </Suspense>
    );
}
