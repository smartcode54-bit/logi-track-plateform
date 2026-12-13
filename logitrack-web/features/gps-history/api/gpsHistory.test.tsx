import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { fakeWeb, json } from "@/test-utils/fakeWeb";
import { type Stop } from "@/lib/gpsHistory";
import { useStopPlaces } from "./gpsHistory";

afterEach(() => vi.unstubAllGlobals());

it("looks up only the coordinates of detected stops, once per distinct list", async () => {
    const web = fakeWeb();
    const path = "/api/go/v1/gps/stop-places";
    web.on("POST", path, () => json(200, { data: ["Hub", null] }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const stop: Stop = { lat: 13.7, lng: 100.5, startIdx: 0, endIdx: 3, startMs: 0, endMs: 180000, durationMs: 180000 };
    const { result, rerender, unmount } = renderHook((stops: Stop[]) => useStopPlaces(stops), { initialProps: [] as Stop[], wrapper });
    expect(web.calls).toHaveLength(0);
    const stops = [stop, { ...stop, lat: 14 }];
    rerender(stops);
    await waitFor(() => expect(result.current).toEqual(["Hub", null]));
    expect(web.calls[0].body).toEqual({ stops: [{ lat: 13.7, lng: 100.5 }, { lat: 14, lng: 100.5 }] });
    rerender(stops.map((s) => ({ ...s, startIdx: 7 })));
    expect(web.count("POST", path)).toBe(1);
    expect(web.count("GET", "/api/go/v1/hubs")).toBe(0);
    unmount();
    client.clear();
});
