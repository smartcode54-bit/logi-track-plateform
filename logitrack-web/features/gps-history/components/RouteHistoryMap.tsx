"use client";

import dynamic from "next/dynamic";
import type { RouteHistoryMapProps } from "./RouteHistoryMapClient";

// The Google map loads on the client only, in its own chunk (same pattern as the dashboard's FleetMap).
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
