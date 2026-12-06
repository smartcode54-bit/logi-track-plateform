"use client";

// GPS devices: `/v1/gps-devices*` over Go (ADR 0033, ADR 0034; `security:manage_gps_devices`). The page is its own chunk.
import dynamic from "next/dynamic";

import { PageLoading } from "@/features/platform/components/PageLoading";

const GoPage = dynamic(() => import("@/features/gps-devices/components/GpsDevicesPage").then((m) => m.GpsDevicesPage), { loading: () => <PageLoading /> });

export default function GpsDevicesRoute() {
    return <GoPage />;
}
