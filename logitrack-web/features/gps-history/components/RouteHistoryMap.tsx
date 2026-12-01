"use client";

import dynamic from "next/dynamic";
import type { RouteHistoryMapProps } from "./RouteHistoryMapClient";

// Leaflet touches `window` — load the map on the client only (same pattern as DashboardVehicleMap).
const RouteHistoryMapClient = dynamic(
    () => import("./RouteHistoryMapClient").then((m) => ({ default: m.RouteHistoryMapClient })),
    {
        ssr: false,
        loading: () => <div className="h-[520px] w-full rounded-lg border bg-muted/30" />,
    },
);

export function RouteHistoryMap(props: RouteHistoryMapProps) {
    return <RouteHistoryMapClient {...props} />;
}
