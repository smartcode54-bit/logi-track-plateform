// T34 (issue #54): the Go operations pages rendered under the app's providers, every request through the BFF
// (/api/go/v1/...). The web has no Firebase SDK since TW7 (operationsImports.test.ts walks the import
// graph). Pinned here: each page loads from its one Go list (the monitor from one aggregate request, no rate
// card, no pricing call: AC 2), a task event makes the board refetch and show the mobile's change without a
// reload (AC 3, through the realtime map's keys), and the export pages through the monitor's cursor and writes
// the file with the lazily loaded xlsx (AC 4).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.value }));

const xlsx = vi.hoisted(() => ({ writeFile: vi.fn(), aoa: vi.fn() }));
vi.mock("xlsx", () => ({
    utils: { aoa_to_sheet: (rows: unknown[][]) => (xlsx.aoa(rows), {}), book_new: () => ({}), book_append_sheet: () => undefined },
    writeFile: xlsx.writeFile,
}));

import { RouteNamespaces } from "@/context/locales/RouteNamespaces";
import { getQueryClient, resetQueryClientForTests } from "@/lib/queryClient";
import { effectsOf } from "@/lib/realtime/eventMap";
import { fakeWeb, json, makeMe } from "@/test-utils/fakeWeb";
import { renderWithProviders } from "@/test-utils/renderWithProviders";
import { stubVirtualLayout } from "@/test-utils/virtualLayout";

import { FirstMileBoardPage, JobAssignBoardPage } from "./TaskBoardPage";
import { DriverMonitorPage } from "@/features/drivers/components/go/DriverMonitorPage";
import { StandbyRecordsPage } from "@/features/standby/components/go/StandbyRecordsPage";
import { IncidentReportsPage } from "@/features/incident-reports/components/go/IncidentReportsPage";

// The monitor is a VirtualTable: jsdom lays nothing out, so its viewport and rows get a height.
let restoreLayout: () => void;
beforeAll(() => {
    restoreLayout = stubVirtualLayout({ viewport: 480, row: 48 });
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => undefined;
    Element.prototype.scrollIntoView ??= () => undefined;
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
});
afterAll(() => restoreLayout());
beforeEach(() => {
});
afterEach(() => {
    mobile.value = false;
    localStorage.removeItem("jobAssign.hiddenColumns");
    resetQueryClientForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    xlsx.writeFile.mockReset();
    xlsx.aoa.mockReset();
});

const CAPS = [
    "operations:view_first_mile",
    "operations:view_line_haul",
    "operations:manage_tasks",
    "operations:view_driver_monitor",
    "operations:edit_trip_details",
    "operations:view_incidents",
    "operations:create_standby",
];

function setup() {
    const web = fakeWeb();
    web.on("GET", "/api/go/v1/me", () => json(200, { data: makeMe({ capabilities: CAPS }) }));
    return web;
}

const renderPage = (pathname: string, ui: React.ReactElement) => {
    window.history.replaceState(null, "", pathname);
    return renderWithProviders(<RouteNamespaces pathname={pathname}>{ui}</RouteNamespaces>, getQueryClient());
};

const params = (url: string) => Object.fromEntries(new URL(url, "http://web.test").searchParams);
const place = (label: string) => ({ raw: label, key: `code:${label}`, label, resolved: true });

const task = (status: string) => ({
    id: "t1", tenantId: "o", taskNo: "FM-12102026-001", taskType: "first_mile", jobCategory: "PRIMARY", status, planAt: "2026-10-11T17:00:00Z",
    planDate: "2026-10-12", planTime: "09:30", actualPickupAt: null, sourceHub: "ALANG-A", sourceHubId: "h1", source: place("วังทองหลาง"),
    destination: "SOCE", destinationHubId: null, destinationSocKey: "SOCE", destinationPlace: place("SOCE"), truckId: null, truckType: "6WH",
    licensePlate: "1กข-1234", driverId: "d1", driverName: "สมชาย ใจดี", helperDriverId: null, helperName: null, runOrder: 1,
    checkInAt: status === "checked_in" ? "2026-10-12T02:00:00Z" : null, checkInLat: null, checkInLng: null, isMultiDelivery: false,
    stops: [], trip: null, createdAt: "2026-10-11T00:00:00Z", updatedAt: "2026-10-11T00:00:00Z",
});

describe("Go operations pages (T34)", () => {
    it("unified assignment opens one form directly, defaults to the filtered type and switches within the same dialog", async () => {
        const web = setup();
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: [] }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        web.on("GET", "/api/go/v1/customers", () => json(200, { data: [] }));
        renderPage("/app/job-assign", <JobAssignBoardPage />);
        const u = userEvent.setup();
        await u.click(await screen.findByRole("combobox", { name: "Job type" }));
        await u.click(await screen.findByRole("option", { name: "Line Haul" }));
        await waitFor(() => expect(web.calls.some((c) => params(c.url).taskType === "line_haul")).toBe(true));
        await u.click(screen.getByRole("button", { name: "Add job" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByRole("heading", { name: "Create Line Haul Task" })).toBeInTheDocument();
        expect(within(dialog).getByRole("combobox", { name: "Source (SOC)" })).toBeInTheDocument();
        await u.click(within(dialog).getByRole("combobox", { name: "Job type" }));
        await u.click(await screen.findByRole("option", { name: "First Mile" }));
        expect(screen.getAllByRole("dialog")).toEqual([dialog]);
        expect(within(dialog).getByRole("combobox", { name: "Pickup Point" })).toBeInTheDocument();
        expect(web.calls.some((c) => c.method === "POST")).toBe(false);
    });

    it("a multi-drop task's destination is a stops chip that lists each stop's progress in place (main 3.6.6)", async () => {
        const web = setup();
        const stop = (index: number, label: string, status: string) => ({ index, destination: label, destinationHubId: null, place: place(label),
            status, deliveredAt: null, sequence: null, sourceId: null, isCustom: false });
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: [{ ...task("in_transit"), isMultiDelivery: true,
            stops: [stop(1, "SOCE", "delivered"), stop(2, "SOCN", "failed"), stop(3, "SOCW", "pending")] }] }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        renderPage("/app/job-assign", <JobAssignBoardPage />);
        const u = userEvent.setup();
        await u.click(await screen.findByRole("button", { name: /3 stops/ }));
        expect(screen.getByText("✓ 1. SOCE")).toBeInTheDocument();
        expect(screen.getByText("✕ 2. SOCN")).toBeInTheDocument();
        expect(screen.getByText("◯ 3. SOCW")).toBeInTheDocument();
        expect(screen.queryByRole("dialog")).toBeNull(); // the chip opens in place, not the task's detail
    });

    it("unified columns show actual pickup, save visibility, and restore it without hiding mobile summaries", async () => {
        const web = setup();
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: [{ ...task("assigned"), actualPickupAt: "2026-10-14T03:00:00Z" }] }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        const view = renderPage("/app/job-assign", <JobAssignBoardPage />);
        expect(await screen.findByText("14/10/2026")).toBeInTheDocument();
        expect(screen.queryByRole("columnheader", { name: "Time" })).toBeNull();
        const table = screen.getByRole("table");
        expect(within(table).getByRole("columnheader", { name: "Actual pickup" })).toBeInTheDocument();
        const u = userEvent.setup();
        await u.click(screen.getByRole("button", { name: "Choose columns" }));
        const driver = screen.getByRole("menuitemcheckbox", { name: "Driver" });
        await u.click(driver);
        await u.keyboard("{Escape}");
        expect(screen.queryByRole("columnheader", { name: "Driver" })).toBeNull();
        // The hidden columns are remembered (main 37a89173), so a column added later still shows by default.
        expect(JSON.parse(localStorage.getItem("jobAssign.hiddenColumns")!)).toEqual(["driver"]);
        view.unmount();
        const restored = renderPage("/app/job-assign", <JobAssignBoardPage />);
        await screen.findByText("FM-12102026-001");
        expect(screen.queryByRole("columnheader", { name: "Driver" })).toBeNull();
        restored.unmount();
        mobile.value = true;
        renderPage("/app/job-assign", <JobAssignBoardPage />);
        const summary = await screen.findByRole("article", { name: "FM-12102026-001" });
        expect(within(summary).getByText("สมชาย ใจดี")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Choose columns" })).toBeNull();
    });

    const ALL_BUT_DRIVER = JSON.stringify(["date", "jobType", "source", "destination", "actualPickup", "truckType", "taskId", "licensePlate",
        "trip", "status", "checkIn"]);
    it.each(["invalid JSON", "[]", '["unknown"]', '["driver","unknown"]', ALL_BUT_DRIVER])("recovers hidden-column preference %s and keeps one data column", async (saved) => {
        localStorage.setItem("jobAssign.hiddenColumns", saved);
        const web = setup();
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: [] }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        renderPage("/app/job-assign", <JobAssignBoardPage />);
        const u = userEvent.setup();
        await u.click(await screen.findByRole("button", { name: "Choose columns" }));
        expect(screen.getAllByRole("menuitemcheckbox")).toHaveLength(12);
        if (saved === ALL_BUT_DRIVER) {
            expect(screen.getByRole("menuitemcheckbox", { name: "Driver" })).toHaveAttribute("aria-disabled", "true");
        }
        await u.keyboard("{Escape}");
        // The data columns shown, the actions column and the selection column (a user who manages tasks).
        expect(screen.getAllByRole("columnheader")).toHaveLength(saved === ALL_BUT_DRIVER ? 3 : saved.includes("driver") ? 13 : 14);
    });

    it("job-assign: driver / no-driver / plate filters go to Go; selected jobs are cancelled or deleted, started ones skipped (main a5d09bb0)", async () => {
        const web = setup();
        const rows = [task("assigned"), { ...task("checked_in"), id: "t2", taskNo: "FM-12102026-002" }];
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: rows }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        web.on("GET", "/api/go/v1/drivers", () => json(200, { data: [{ id: "d1", displayName: "สมชาย ใจดี" }] }));
        web.on("DELETE", "/api/go/v1/tasks/t1", () => new Response(null, { status: 204 }));
        renderPage("/app/job-assign", <JobAssignBoardPage />);
        const u = userEvent.setup();
        await screen.findByText("FM-12102026-002");

        await u.click(screen.getByRole("combobox", { name: "Driver" }));
        await u.click(await screen.findByRole("option", { name: "No driver yet" }));
        await waitFor(() => expect(web.calls.some((c) => params(c.url).driverId === "__none__")).toBe(true));
        await u.type(screen.getByLabelText("License plate"), "1กข 12");
        await waitFor(() => expect(web.calls.some((c) => params(c.url).plate === "1กข 12" && params(c.url).driverId === "__none__")).toBe(true));
        await u.click(screen.getByRole("button", { name: "Clear filters" }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull());

        await u.click(screen.getByRole("checkbox", { name: "Select all" }));
        expect(screen.getByText("2 selected")).toBeInTheDocument();
        await u.click(screen.getByRole("button", { name: "Delete selected" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText(/Permanently delete 1 job\(s\)/)).toBeInTheDocument();
        expect(within(dialog).getByText(/1 job\(s\) already started/)).toBeInTheDocument();
        await u.click(within(dialog).getByRole("button", { name: "Delete" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(web.calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["/api/go/v1/tasks/t1"]);
    });

    it("mobile summary shows the task, driver and status, opens the same details, and fetches one list", async () => {
        mobile.value = true;
        const web = setup();
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: [task("assigned")] }));
        web.on("GET", "/api/go/v1/tasks/t1", () => json(200, { data: task("assigned") }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        renderPage("/app/first-mile", <FirstMileBoardPage />);
        const summary = await screen.findByRole("article", { name: "FM-12102026-001" });
        expect(within(summary).getByText("สมชาย ใจดี")).toBeInTheDocument();
        expect(within(summary).getByText("Assigned")).toBeInTheDocument();
        expect(screen.queryByRole("table")).toBeNull();
        await userEvent.setup().click(within(summary).getByRole("button", { name: "View FM-12102026-001" }));
        expect(await screen.findByRole("dialog")).toBeInTheDocument();
        expect(web.calls.filter((c) => new URL(c.url, "http://web.test").pathname === "/api/go/v1/tasks")).toHaveLength(1);
    });

    it("first-mile board: one Go list for the day; a task event refetches it and shows the mobile's check-in (AC 3)", async () => {
        const web = setup();
        let status = "assigned";
        web.on("GET", "/api/go/v1/tasks", () => json(200, { data: [task(status)] }));
        web.on("GET", "/api/go/v1/hubs", () => json(200, { data: [] }));
        renderPage("/app/first-mile", <FirstMileBoardPage />);
        expect(await screen.findByText("FM-12102026-001")).toBeInTheDocument();
        expect(await screen.findByText("Assigned")).toBeInTheDocument();
        const first = web.calls.find((c) => c.url.startsWith("/api/go/v1/tasks"))!;
        expect(params(first.url)).toMatchObject({ taskType: "first_mile", limit: "200" });
        expect(params(first.url).date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        // The driver checks in on the phone: Go publishes task.checked_in; the realtime map makes the board stale.
        status = "checked_in";
        await act(async () => {
            for (const i of effectsOf({ event: "task.checked_in", data: { entity: "task", id: "t1", changed: ["status"] } }).invalidate) {
                await getQueryClient().invalidateQueries({ queryKey: i.queryKey });
            }
        });
        expect(await screen.findByText("Checked in")).toBeInTheDocument();
        // Besides the board: the hub master of the source-hub picker (one cached request, TW8), nothing else.
        expect(web.calls.filter((c) => !c.url.startsWith("/api/go/v1/tasks") && !c.url.startsWith("/api/go/v1/me") && !c.url.includes("firebase-token"))
            .map((c) => c.url)).toEqual(["/api/go/v1/hubs"]);
    });

    it("driver monitor: one aggregate request, the facets on screen, no rate card or pricing call (AC 2); the export pages through the cursor (AC 4)", async () => {
        const web = setup();
        const row = (id: string, tripNo: string) => ({
            id, tenantId: "o", tripNo, status: "delivered", jobType: "first_mile", jobCategory: "PRIMARY", createdAt: "2026-10-11T02:00:00Z",
            updatedAt: "2026-10-11T02:00:00Z", deliveredAt: "2026-10-11T06:00:00Z", taskId: "t1", taskNo: "FM-1", taskStatus: "completed",
            checkInAt: "2026-10-11T01:00:00Z", runOrder: 1, planAt: null, driverId: "d1", driverName: "สมชาย", origin: place("ALANG-A"),
            destination: place("SOCE"), stops: [], truck: { truckId: "k1", plate: "1กข-1234", key: "id:k1", vehicleClass: "6WH", vehicleClassKey: "6WH" },
            partnerCode: null, sealCode: "S1", isMultiDelivery: false, incidentCount: 0, photoCount: 2,
        });
        web.on("GET", "/api/go/v1/trips/monitor", (c) => {
            const q = params(c.url);
            if (q.facets === "false") return q.cursor ? json(200, { data: [row("r2", "SPXTH-2")] }) : json(200, { data: [row("r1", "SPXTH-1")], nextCursor: "p2" });
            // The table's next page (the pager asks for it past the loaded rows): no facets.
            if (q.cursor) return json(200, { data: [row("r2", "SPXTH-2")] });
            return json(200, { data: [row("r1", "SPXTH-1")], nextCursor: "p2", meta: { facets: { total: 412, statusCounts: { delivered: 400, in_transit: 12 }, incident: 3,
                origins: [], destinations: [], plates: [], vehicleClasses: [], partners: [] } } });
        });
        renderPage("/app/driver-monitor", <DriverMonitorPage />);
        expect(await screen.findByText("SPXTH-1")).toBeInTheDocument();
        expect(await screen.findByText("412")).toBeInTheDocument();
        const monitorCalls = web.calls.filter((c) => c.url.startsWith("/api/go/v1/trips/monitor"));
        // One aggregate request carries the rows and the facets; any later one is the keyset's next page.
        expect(monitorCalls.filter((c) => !params(c.url).cursor)).toHaveLength(1);
        expect(params(monitorCalls[0].url)).toMatchObject({ limit: "200" });
        expect(monitorCalls.slice(1).every((c) => params(c.url).cursor === "p2")).toBe(true);
        expect(web.calls.some((c) => /rate-entries|fuel-adjustments|billing\/compute|computeTripBillingSnapshot/.test(c.url))).toBe(false);

        const u = userEvent.setup();
        await u.click(screen.getByRole("button", { name: /Export/ }));
        await u.click(await screen.findByRole("button", { name: /Excel/ }));
        await waitFor(() => expect(xlsx.writeFile).toHaveBeenCalledTimes(1));
        const exportCalls = web.calls.filter((c) => c.url.startsWith("/api/go/v1/trips/monitor") && params(c.url).facets === "false");
        expect(exportCalls.map((c) => params(c.url).cursor ?? "")).toEqual(["", "p2"]);
        const sheet = xlsx.aoa.mock.calls[0][0] as unknown[][];
        expect(sheet.slice(1).map((r) => r[0])).toEqual(["SPXTH-1", "SPXTH-2"]);
    });

    it("standby and incidents: one keyset list each, the driver's name from the row (no driver listener)", async () => {
        const web = setup();
        web.on("GET", "/api/go/v1/standby", () => json(200, { data: [{ id: "s1", tenantId: "o", driverId: "d1", driverName: "สมหญิง", taskId: null, tripId: null,
            jobCategory: null, startLocation: "A", endLocation: "B", startedAt: null, endedAt: null, durationMinutes: 45, note: null, status: "completed",
            lat: null, lng: null, truckId: null, truckLicensePlate: null, photos: [], createdAt: "2026-10-11T00:00:00Z" }], nextCursor: "n" }));
        web.on("GET", "/api/go/v1/incidents", () => json(200, { data: [{ id: "i1", tenantId: "o", tripId: "r1", tripNo: "SPXTH-7", driverId: "d1",
            driverName: "สมปอง", delayCause: "incident_cause_tire", description: "ยางแตก", lat: null, lng: null, truckId: null, truckLicensePlate: "1กข",
            mapPhoto: null, situation1Photo: null, situation2Photo: null, reportedByKind: "driver", createdAt: "2026-10-11T00:00:00Z" }] }));
        const standby = renderPage("/app/standby-records", <StandbyRecordsPage />);
        expect(await screen.findByText("สมหญิง")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
        standby.unmount();
        renderPage("/app/incident-reports", <IncidentReportsPage />);
        expect(await screen.findByText("SPXTH-7")).toBeInTheDocument();
        expect(screen.getByText("TIRE")).toBeInTheDocument();
        expect(web.calls.some((c) => c.url.startsWith("/api/go/v1/drivers"))).toBe(false);
    });
});
