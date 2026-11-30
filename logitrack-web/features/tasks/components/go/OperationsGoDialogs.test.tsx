// T34 (issue #54), the review panel of PR #167: the Go operations pages and dialogs, rendered under the app's
// providers with every request through the BFF (/api/go/v1/...). Pinned here:
// - the boards' SOC and source-hub filters are server parameters (W9): a SOCN task past row 200 of a busy day is on
//   the first page, and the hub picker offers every hub of the Go master (TW8);
// - the monitor is a VirtualTable (developer-spec.md §10.10 W9, TW8: 5,000 rows reached by scrolling with fewer than
//   100 rows in the DOM), has no revenue column (the owner's July layout), and its export shows a count only when it
//   is the count of the filtered set;
// - resolving a stuck trip as delivered sends the editor's delivery time (the billing period it falls in);
// - the trip editor's route and stops need operations:manage_tasks when the trip has a task (Go refuses the mirror);
// - the task form edits the stored stops and sends them only when they were touched;
// - the job-assign import keeps a type's created rows when a later type fails, and never posts them twice.
// - the import sends the actual pickup and the driver cells as read, and shows the driver Go matched (or why not).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const sheet = vi.hoisted(() => ({ rows: [] as unknown[][] }));
vi.mock("xlsx", () => ({
    read: () => ({ SheetNames: ["S"], Sheets: { S: {} } }),
    SSF: { parse_date_code: () => null },
    utils: {
        sheet_to_json: () => sheet.rows,
        aoa_to_sheet: () => ({}),
        book_new: () => ({}),
        book_append_sheet: () => undefined,
    },
    writeFile: vi.fn(),
}));

import { RouteNamespaces } from "@/context/locales/RouteNamespaces";
import { getQueryClient, resetQueryClientForTests } from "@/lib/queryClient";
import { foldSearchText, matchesTerms, searchTerms } from "@/lib/searchText";
import { fakeWeb, goErr, json, makeMe, type FakeCall } from "@/test-utils/fakeWeb";
import { renderWithProviders } from "@/test-utils/renderWithProviders";
import { scrollViewport, stubVirtualLayout } from "@/test-utils/virtualLayout";

import { FirstMileBoardPage } from "./TaskBoardPage";
import { TaskFormDialog, editStopsPatch } from "./TaskFormDialog";
import { TaskImportDialog, actualPickupLabel, cellDateTime } from "./TaskImportDialog";
import { DriverMonitorPage } from "@/features/drivers/components/go/DriverMonitorPage";
import { TripEditDialog } from "@/features/drivers/components/go/TripEditDialog";
import type { TaskDTO } from "../../api/tasks.go";

const ROW = 48;
let restoreLayout: () => void;
beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => undefined;
    Element.prototype.scrollIntoView ??= () => undefined;
    globalThis.ResizeObserver ??= class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver;
    restoreLayout = stubVirtualLayout({ viewport: 480, row: ROW });
});
afterAll(() => restoreLayout());
beforeEach(() => {
});
afterEach(() => {
    resetQueryClientForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sheet.rows = [];
});

const ALL_CAPS = [
    "operations:view_first_mile",
    "operations:view_line_haul",
    "operations:manage_tasks",
    "operations:view_driver_monitor",
    "operations:edit_trip_details",
];

const HUBS = [
    { id: "h1", sourceId: "ALANG-A", sourceNameTh: "วังทองหลาง", sourceNameEn: null, stationType: "HUB", linkedPartyId: "p1", linkedCustomerKind: "customer" },
    { id: "h2", sourceId: "SOCE", sourceNameTh: "บัวโรย", sourceNameEn: null, stationType: "SOC", linkedPartyId: "p1", linkedCustomerKind: "customer" },
    { id: "h3", sourceId: "SPK890174", sourceNameTh: "ห้วยขวาง10", sourceNameEn: null, stationType: "HUB", linkedPartyId: "p1", linkedCustomerKind: "customer" },
    { id: "h4", sourceId: "RC-01", sourceNameTh: "ศูนย์คืนสินค้า", sourceNameEn: null, stationType: "SOC" },
    // Linked to the same customer as the rest, so a form that asks for the customer first still pages through them.
    ...Array.from({ length: 60 }, (_, i) => ({ id: `hx${i}`, sourceId: `HUB-${String(i).padStart(3, "0")}`, sourceNameTh: `ฮับ ${i}`,
        sourceNameEn: null, stationType: "HUB", linkedPartyId: "p1", linkedCustomerKind: "customer" })),
];

/**
 * `GET /v1/hubs` as Go answers it (UI2B): `q` folded as lib/searchText.ts folds (Go's searchtext mirrors it), every
 * word in the code or a name; `stationType`; ordered by code; one page with `limit`, else the whole master.
 */
function goHubs(call: FakeCall) {
    const q = params(call.url);
    const terms = searchTerms(q.q);
    // ?linkedPartyId keeps the stations of those billing parties, as hubs.linkedToAny does: a station linked to
    // nobody (RC-01) is no pick of a form that asks for the customer first.
    const parties = q.linkedPartyId ? q.linkedPartyId.split(",") : [];
    const rows = HUBS.filter((h) => (!q.stationType || h.stationType === q.stationType) &&
        (parties.length === 0 || (h.linkedPartyId != null && parties.includes(h.linkedPartyId))) &&
        matchesTerms(foldSearchText(`${h.sourceId} ${h.sourceNameTh} ${h.sourceNameEn ?? ""}`), terms))
        .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));
    if (!q.limit) return json(200, { data: rows });
    const limit = Number(q.limit);
    return json(200, { data: rows.slice(0, limit), ...(rows.length > limit ? { nextCursor: "next" } : {}) });
}

/** `GET /v1/hubs/{code}`: one hub by its code (case-insensitive), else 404. */
function goHub(call: FakeCall) {
    const code = decodeURIComponent(call.url.split("?")[0].slice("/api/go/v1/hubs/".length)).toUpperCase();
    const hub = HUBS.find((h) => h.sourceId.toUpperCase() === code);
    return hub ? json(200, { data: hub }) : goErr(404, "not_found");
}

function setup(caps = ALL_CAPS, principal = makeMe({ capabilities: caps })) {
    const web = fakeWeb();
    web.on("GET", "/api/go/v1/me", () => json(200, { data: principal }));
    web.on("GET", "/api/go/v1/hubs", goHubs);
    web.on("GET", /^\/api\/go\/v1\/hubs\/[^/]+$/, goHub);
    web.on("GET", "/api/go/v1/customers", () => json(200, { data: [{ id: "c1", billingPartyId: "p1", code: "CJSF", name: "CJ" }] }));
    return web;
}

const renderPage = (pathname: string, ui: React.ReactElement) => {
    window.history.replaceState(null, "", pathname);
    return renderWithProviders(<RouteNamespaces pathname={pathname}>{ui}</RouteNamespaces>, getQueryClient());
};

const params = (url: string) => Object.fromEntries(new URL(url, "http://web.test").searchParams);
const place = (label: string) => ({ raw: label, key: `code:${label}`, label, resolved: true });

function task(over: Partial<TaskDTO> = {}): TaskDTO {
    return {
        id: "t1", tenantId: "o", taskNo: "FM-12102026-001", taskType: "first_mile", jobCategory: "PRIMARY", status: "pending", planAt: "2026-10-11T17:00:00Z",
        planDate: "2026-10-12", planTime: "09:30", actualPickupAt: null, sourceHub: "ALANG-A", sourceHubId: "h1", source: place("ALANG-A"),
        destination: "SOCE", destinationHubId: null, destinationSocKey: "SOCE", destinationPlace: place("SOCE"), truckId: null, truckType: "6WH",
        licensePlate: null, driverId: null, driverName: null, helperDriverId: null, helperName: null, runOrder: null, checkInAt: null, checkInLat: null,
        checkInLng: null, isMultiDelivery: false, stops: [], trip: null, createdAt: "2026-10-11T00:00:00Z", updatedAt: "2026-10-11T00:00:00Z",
        billingPartyId: "p1", ...over,
    };
}

const stop = (index: number, destination: string) => ({ index, destination, destinationHubId: null, place: place(destination), status: "pending",
    deliveredAt: null, sequence: index - 1, sourceId: null, isCustom: false });

describe("boards: the SOC and source-hub filters are server parameters (W9)", () => {
    it("a SOCN task past row 200 of a busy day shows on the first page; the hub picker offers every hub of the Go master", async () => {
        const web = setup();
        const day = Array.from({ length: 200 }, (_, i) => task({ id: `e${i}`, taskNo: `FM-E-${i}` }));
        const socn = task({ id: "n1", taskNo: "FM-SOCN-201", destination: "SOCN", destinationSocKey: "SOCN", destinationPlace: place("SOCN") });
        web.on("GET", "/api/go/v1/tasks", (c) => {
            const q = params(c.url);
            if (q.destination === "code:SOCN") return json(200, { data: [socn] });
            if (q.sourceHub) return json(200, { data: [] });
            return json(200, { data: day, nextCursor: "page2" });
        });
        renderPage("/app/first-mile", <FirstMileBoardPage />);
        expect(await screen.findByText("FM-E-0")).toBeInTheDocument();
        expect(screen.queryByText("FM-SOCN-201")).toBeNull();

        const u = userEvent.setup();
        // A combobox takes no name from its content: the trigger is found by its text.
        await u.click(screen.getByText("All SOCs").closest("button")!);
        await u.click(await screen.findByRole("option", { name: "SOCN" }));
        expect(await screen.findByText("FM-SOCN-201")).toBeInTheDocument();
        expect(screen.queryByText("No tasks found")).toBeNull();
        const socCall = web.calls.filter((c) => c.url.startsWith("/api/go/v1/tasks")).at(-1)!;
        expect(params(socCall.url)).toMatchObject({ taskType: "first_mile", destination: "code:SOCN", limit: "200" });

        // The source-hub picker lists the Go master (62 hubs), not the loaded rows' one source.
        await u.click(screen.getByText("All Pickup Points").closest("button")!);
        expect(await screen.findByText("ฮับ 59")).toBeInTheDocument();
        await u.click(screen.getByText("ฮับ 59"));
        await waitFor(() => expect(params(web.calls.filter((c) => c.url.startsWith("/api/go/v1/tasks")).at(-1)!.url).sourceHub).toBe("code:HUB-059"));
    });
});

function monitorRow(i: number) {
    return {
        id: `r${i}`, tenantId: "o", tripNo: `SPXTH-${i}`, status: "delivered", jobType: "first_mile", jobCategory: "PRIMARY",
        createdAt: "2026-10-11T02:00:00Z", updatedAt: "2026-10-11T02:00:00Z", deliveredAt: "2026-10-11T06:00:00Z", taskId: null, taskNo: null,
        taskStatus: null, checkInAt: null, runOrder: null, planAt: null, driverId: "d1", driverName: `Driver ${i}`, origin: place("ALANG-A"),
        destination: place("SOCE"), stops: [], truck: null, partnerCode: null, sealCode: null, isMultiDelivery: false, incidentCount: 0,
        photoCount: 0, price: { estimateThb: 1200, unpricedReason: null, manualOverride: false, jobCategoryAtPricing: "PRIMARY",
            isMultiDelivery: false, computedAt: "2026-10-11T06:00:00Z" },
    };
}

function monitorWeb(total: number, customer = false) {
    const web = setup(ALL_CAPS, customer ? makeMe({ tenant: null, platformRoles: [], steward: false,
        customerScopes: [{ billingPartyId: "p1", name: "Customer" }], capabilities: ALL_CAPS }) : undefined);
    const all = Array.from({ length: total }, (_, i) => monitorRow(i));
    web.on("GET", "/api/go/v1/trips/monitor", (c) => {
        const q = params(c.url);
        const from = q.cursor ? Number(q.cursor) : 0;
        const limit = Number(q.limit ?? 200);
        const page = all.slice(from, from + limit);
        const next = from + limit < all.length ? String(from + limit) : undefined;
        const meta = q.cursor || q.facets === "false" ? undefined : { facets: { total, statusCounts: { delivered: total }, incident: 0, origins: [],
            destinations: [], plates: [], vehicleClasses: [], partners: [] } };
        return json(200, { data: page, ...(next ? { nextCursor: next } : {}), ...(meta ? { meta } : {}) });
    });
    return web;
}

describe("driver monitor: Table + Virtual (§10.10 W9, TW8)", () => {
    const viewport = () => screen.getByRole("region", { name: "Driver monitor" });
    const domRows = () => viewport().querySelectorAll("tbody tr[data-index]");

    it("5,000 trips: scrolling pages to the last row while fewer than 100 rows are in the DOM; no revenue column", async () => {
        const total = 5000;
        const web = monitorWeb(total);
        renderPage("/app/driver-monitor", <DriverMonitorPage />);
        expect(await screen.findByText("200 rows loaded")).toBeInTheDocument();
        // The owner's July layout: the price is in the detail and the export, not a table column.
        expect(within(viewport()).queryByText("Estimated revenue")).toBeNull();
        expect(within(viewport()).getAllByRole("columnheader")).toHaveLength(12);

        let loaded = 200;
        let maxDomRows = domRows().length;
        while (loaded < total) {
            scrollViewport(viewport(), "end", ROW, loaded);
            loaded += 200;
            await screen.findByText(`${loaded} rows loaded`);
            maxDomRows = Math.max(maxDomRows, domRows().length);
        }
        scrollViewport(viewport(), "end", ROW, total);
        expect(screen.getByText("SPXTH-4999")).toBeInTheDocument();
        expect(screen.queryByText("SPXTH-0")).toBeNull();
        expect(screen.getByText("All rows loaded")).toBeInTheDocument();
        maxDomRows = Math.max(maxDomRows, domRows().length);
        expect(maxDomRows).toBeGreaterThan(0);
        expect(maxDomRows).toBeLessThan(100);
        expect(web.calls.filter((c) => c.url.startsWith("/api/go/v1/trips/monitor"))).toHaveLength(total / 200);
    }, 60_000);

    it("customer phone: the same 5,000 trips page through one summary column with fewer than 100 rows", async () => {
        vi.stubGlobal("innerWidth", 375);
        const restore = stubVirtualLayout({ viewport: 480, row: 260, width: 375 });
        try {
            const total = 5000;
            const web = monitorWeb(total, true);
            renderPage("/app/driver-monitor", <DriverMonitorPage />);
            await screen.findByText("200 rows loaded");
            const region = screen.getByRole("region", { name: "Your trips" });
            expect(within(region).getAllByRole("columnheader")).toHaveLength(1);
            expect(within(region).queryByText("Estimated revenue")).toBeNull();
            let maxRows = 0;
            for (let loaded = 200; loaded <= total; loaded += 200) {
                await screen.findByText(`${loaded} rows loaded`);
                maxRows = Math.max(maxRows, region.querySelectorAll("tbody tr[data-index]").length);
                scrollViewport(region, "end", 260, loaded);
            }
            expect(screen.getByRole("button", { name: "View trip SPXTH-4999 and evidence" })).toBeInTheDocument();
            expect(maxRows).toBeGreaterThan(0);
            expect(maxRows).toBeLessThan(100);
            expect(web.calls.filter((c) => c.url.startsWith("/api/go/v1/trips/monitor"))).toHaveLength(total / 200);
        } finally {
            restore();
        }
    }, 60_000);

    it.each([false, true])("the export shows the facets total only with no filter on (customer phone: %s)", async (customer) => {
        if (customer) vi.stubGlobal("innerWidth", 375);
        monitorWeb(412, customer);
        renderPage("/app/driver-monitor", <DriverMonitorPage />);
        expect(await screen.findByText("200 rows loaded")).toBeInTheDocument();
        const u = userEvent.setup();
        await u.click(screen.getByRole("button", { name: /^Export$/ }));
        expect(await screen.findByText("412 trips match these filters.")).toBeInTheDocument();
        await u.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByText("412 trips match these filters.")).toBeNull());
        // A filter on (first mile), more pages to load: no up-front number (it would be the unfiltered range).
        if (customer) await u.click(screen.getByRole("button", { name: "More filters" }));
        await u.click(screen.getByRole("button", { name: "First Mile" }));
        await waitFor(() => expect(screen.getByRole("button", { name: /Clear/ })).toBeInTheDocument());
        await u.click(screen.getByRole("button", { name: /^Export$/ }));
        expect(await screen.findByRole("dialog", { name: "Export trips" })).toBeInTheDocument();
        expect(screen.queryByText(/trips match these filters/)).toBeNull();
    });
});

function tripDetail(over: Record<string, unknown> = {}) {
    return {
        id: "r1", tenantId: "o", tripNo: "SPXTH-1", status: "in_transit", jobType: "first_mile", jobCategory: "PRIMARY", taskId: null, driverId: null,
        driverName: null, origin: "ALANG-A", originHubId: "h1", originPlace: place("ALANG-A"), destination: "SOCE", destinationHubId: "h2",
        destinationPlace: place("SOCE"), sealCode: null, partnerCode: null, truckId: null, truckLicensePlate: null, vehicleClass: null,
        deliveredAt: null, isMultiDelivery: false, createdAt: "2026-09-28T02:00:00Z", updatedAt: "2026-09-28T02:00:00Z", stops: [], photos: [],
        ...over,
    };
}

describe("trip editor", () => {
    it("resolve -> delivered sends the delivery time typed in the editor (the billing period it falls in)", async () => {
        const web = setup();
        web.on("GET", "/api/go/v1/trips/r1", () => json(200, { data: tripDetail() }));
        web.on("POST", "/api/go/v1/trips/r1/deliver", () => json(200, { data: tripDetail({ status: "delivered" }) }));
        const onClose = vi.fn();
        renderPage("/app/driver-monitor", <TripEditDialog tripId="r1" onClose={onClose} />);
        const input = await screen.findByLabelText(/Delivered at|Delivery/i, { selector: "input" });
        fireEvent.change(input, { target: { value: "2026-09-28T18:00" } });
        const u = userEvent.setup();
        await u.click(screen.getByRole("button", { name: "Resolve stuck job" }));
        await u.click(await screen.findByText("Mark delivered"));
        expect(screen.getByTestId("resolve-delivered-at")).toHaveTextContent("28/09/2026 18:00");
        await u.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        const post = web.calls.find((c) => c.url === "/api/go/v1/trips/r1/deliver")!;
        expect(post.body).toEqual({ deliveredAt: new Date("2026-09-28T18:00").toISOString(), photos: [] });
    });

    it("an empty delivery time leaves Go's order (the trip's own, else now): no deliveredAt sent", async () => {
        const web = setup();
        web.on("GET", "/api/go/v1/trips/r1", () => json(200, { data: tripDetail() }));
        web.on("POST", "/api/go/v1/trips/r1/deliver", () => json(200, { data: tripDetail({ status: "delivered" }) }));
        renderPage("/app/driver-monitor", <TripEditDialog tripId="r1" onClose={vi.fn()} />);
        const u = userEvent.setup();
        await u.click(await screen.findByRole("button", { name: "Resolve stuck job" }));
        await u.click(await screen.findByText("Mark delivered"));
        await u.click(screen.getByRole("button", { name: "Confirm" }));
        await waitFor(() => expect(web.calls.some((c) => c.url === "/api/go/v1/trips/r1/deliver")).toBe(true));
        expect(web.calls.find((c) => c.url === "/api/go/v1/trips/r1/deliver")!.body).toEqual({ photos: [] });
    });

    it("without operations:manage_tasks the route and the stops of a trip with a task are locked (Go refuses the mirror)", async () => {
        const web = setup(ALL_CAPS.filter((c) => c !== "operations:manage_tasks"));
        web.on("GET", "/api/go/v1/trips/r1", () => json(200, { data: tripDetail({ taskId: "t1" }) }));
        web.on("GET", "/api/go/v1/tasks/t1", () => json(200, { data: task() }));
        renderPage("/app/driver-monitor", <TripEditDialog tripId="r1" onClose={vi.fn()} />);
        expect(await screen.findByText(/editing them needs the "Manage tasks" permission/)).toBeInTheDocument();
        for (const label of ["ALANG-A — วังทองหลาง", "SOCE — บัวโรย"]) expect((await screen.findByText(label)).closest("button")).toBeDisabled();
        expect(screen.getByRole("button", { name: "Add Delivery Stop" })).toBeDisabled();
    });
});

describe("task form: the stops as stored, sent only when touched", () => {
    const multi = (over: Partial<TaskDTO> = {}) => task({ isMultiDelivery: true, stops: [stop(1, "SPK1"), stop(2, "SPK2")], ...over });
    const patches = (web: ReturnType<typeof setup>) => web.calls.filter((c: FakeCall) => c.method === "PATCH");

    it("switching a duplicated multi-drop job clears the old route and stops before creating the other type", async () => {
        const web = setup();
        web.on("POST", "/api/go/v1/tasks", () => json(201, { data: task({ taskType: "line_haul", taskNo: "LH-NEW" }) }));
        const onClose = vi.fn();
        renderPage("/app/job-assign", <TaskFormDialog mode="duplicate" taskType="first_mile" task={multi({ billingPartyId: "old-party" })} allowTypeSwitch onClose={onClose} />);
        const u = userEvent.setup();
        await u.click(await screen.findByRole("combobox", { name: "Job type" }));
        await u.click(await screen.findByRole("option", { name: "Line Haul" }));
        expect(screen.getByRole("checkbox")).not.toBeChecked();
        expect(screen.getByRole("combobox", { name: "Customer" })).toHaveTextContent("Select customer");
        expect(screen.queryByText("SPK1")).toBeNull();
        expect(screen.queryByText("SPK2")).toBeNull();
        const source = screen.getByRole("combobox", { name: "Source (SOC)" });
        // The customer went with the route: until one is chosen again, no place can be picked.
        expect(source).toBeDisabled();
        expect(source).toHaveTextContent("Select the customer first");
        await u.click(screen.getByRole("combobox", { name: "Customer" }));
        await u.click(await screen.findByRole("option", { name: /CJSF/ }));
        await waitFor(() => expect(source).toBeEnabled());
        await u.click(source);
        await u.click(await screen.findByRole("option", { name: /SOCE — บัวโรย/ }));
        await u.click(screen.getByRole("combobox", { name: "Destination (Hub)" }));
        await u.type(screen.getByPlaceholderText("Search..."), "SPK890174");
        await u.click(await screen.findByRole("option", { name: /SPK890174 — ห้วยขวาง10/ }));
        await u.click(screen.getByRole("button", { name: "Create Assignment" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        const body = web.calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
        expect(body).toMatchObject({ taskType: "line_haul", sourceHub: "SOCE", destination: "SPK890174", billingPartyId: "p1" });
        expect(body).not.toHaveProperty("deliveryStops");
        expect(body).not.toHaveProperty("isMultiDelivery");
    });

    it("a new multi-drop job: the destination field is hidden and stop 1 goes out as the destination", async () => {
        const web = setup();
        web.on("POST", "/api/go/v1/tasks", () => json(201, { data: task({ taskNo: "FM-NEW-2" }) }));
        const onClose = vi.fn();
        renderPage("/app/first-mile", <TaskFormDialog mode="create" taskType="first_mile" allowTypeSwitch={false} onClose={onClose} />);
        const u = userEvent.setup();
        await u.click(await screen.findByRole("combobox", { name: "Customer" }));
        await u.click(await screen.findByRole("option", { name: /CJSF/ }));
        const source = screen.getByRole("combobox", { name: "Pickup Point" });
        await waitFor(() => expect(source).toBeEnabled());
        await u.click(source);
        await u.type(screen.getByPlaceholderText("Search..."), "SPK890174");
        await u.click(await screen.findByRole("option", { name: /SPK890174 — ห้วยขวาง10/ }));
        await u.click(screen.getByRole("checkbox"));
        expect(screen.queryByRole("combobox", { name: "Destination (SOC)" })).toBeNull();
        await u.click(screen.getByRole("combobox", { name: "Stop 1" }));
        await u.click(await screen.findByRole("option", { name: /SOCE — บัวโรย/ }));
        await u.click(screen.getByRole("combobox", { name: "Stop 2" }));
        await u.type(screen.getByPlaceholderText("Search..."), "SPK890174");
        await u.click(await screen.findByRole("option", { name: /SPK890174 — ห้วยขวาง10/ }));
        await u.click(screen.getByRole("button", { name: "Create Assignment" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(web.calls.find((c) => c.method === "POST")!.body).toMatchObject({ destination: "SOCE", isMultiDelivery: true,
            deliveryStops: [{ destination: "SOCE" }, { destination: "SPK890174" }] });
    });

    async function open(t: TaskDTO) {
        const web = setup();
        web.on("PATCH", `/api/go/v1/tasks/${t.id}`, () => json(200, { data: t }));
        const onClose = vi.fn();
        renderPage("/app/first-mile", <TaskFormDialog mode="edit" taskType="first_mile" task={t} allowTypeSwitch={false} onClose={onClose} />);
        await waitFor(() => expect(web.calls.some((c) => c.url.startsWith("/api/go/v1/customers"))).toBe(true));
        await act(async () => undefined);
        return { web, onClose, u: userEvent.setup() };
    }

    it("a pending task whose stop 1 is not its destination: stop 1 shows, a date edit sends no stops", async () => {
        const { web, onClose, u } = await open(multi());
        expect(screen.getByText("SPK1")).toBeInTheDocument();
        expect(screen.getByText("SPK2")).toBeInTheDocument();
        fireEvent.change(document.getElementById("task-date")!, { target: { value: "2026-10-14" } });
        await u.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(patches(web).map((c) => c.body)).toEqual([{ date: "2026-10-14" }]);
    });

    it("a checked-in task: a pickup-time edit sends only that (no 409 task_in_progress for unchanged stops)", async () => {
        const { web, onClose, u } = await open(multi({ status: "checked_in" }));
        fireEvent.change(document.getElementById("task-pickup")!, { target: { value: "2026-10-12T10:00" } });
        await u.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(patches(web).map((c) => Object.keys(c.body as object))).toEqual([["actualPickupAt"]]);
    });

    it("stops touched on a task past assigned: said here, no request", async () => {
        const { web, onClose, u } = await open(multi({ status: "in_transit", stops: [stop(1, "SPK1"), stop(2, "SPK2"), stop(3, "SPK3")] }));
        const removes = screen.getAllByRole("button", { name: "Remove Stop" });
        await u.click(removes[2]);
        await u.click(screen.getByRole("button", { name: "Save Changes" }));
        expect(await screen.findByText("The planned stops change only while the task is pending or assigned.")).toBeInTheDocument();
        expect(patches(web)).toEqual([]);
        expect(onClose).not.toHaveBeenCalled();
    });

    it("editStopsPatch: untouched, case-only and unchanged lists send nothing; a real change sends the list as edited", () => {
        const t = multi({ stops: [stop(1, "SOCE"), stop(2, "SPK2")] });
        expect(editStopsPatch(t, { multi: true, stops: ["X", "Y"] }, false)).toBeUndefined();
        expect(editStopsPatch(t, { multi: true, stops: ["soce ", "spk2"] }, true)).toBeUndefined();
        expect(editStopsPatch(t, { multi: true, stops: ["SPK2", "SOCE"] }, true)).toEqual({ isMultiDelivery: true,
            deliveryStops: [{ destination: "SPK2" }, { destination: "SOCE" }] });
        expect(editStopsPatch(t, { multi: false, stops: ["SOCE", "SPK2"] }, true)).toEqual({ isMultiDelivery: false, deliveryStops: [] });
        expect(editStopsPatch(task(), { multi: false, stops: [] }, true)).toBeUndefined();
    });
});

describe("hub pickers: a server search per term, each value labelled by a single-record lookup (UI2B)", () => {
    const hubCalls = (web: ReturnType<typeof setup>) => web.calls.filter((c) => c.url.split("?")[0] === "/api/go/v1/hubs");
    const lookups = (web: ReturnType<typeof setup>) => web.calls.filter((c) => c.url.startsWith("/api/go/v1/hubs/")).map((c) => c.url);

    it("task form: the customer first narrows both place searches to its party; a Thai term without its tone mark finds the hub", async () => {
        const web = setup();
        web.on("POST", "/api/go/v1/tasks", () => json(201, { data: task({ taskNo: "FM-NEW-1" }) }));
        const onClose = vi.fn();
        renderPage("/app/first-mile", <TaskFormDialog mode="create" taskType="first_mile" allowTypeSwitch={false} onClose={onClose} />);
        const source = await screen.findByRole("combobox", { name: "Pickup Point" });
        expect(hubCalls(web)).toEqual([]); // nothing is read before a list opens: no whole master
        expect(source).toBeDisabled(); // and no place is pickable before the customer

        const u = userEvent.setup();
        await u.click(screen.getByRole("combobox", { name: "Customer" }));
        await u.click(await screen.findByRole("option", { name: /CJSF/ }));
        await waitFor(() => expect(source).toBeEnabled());

        await u.click(source);
        // Both kinds stay selectable, the preferred one (HUB for a first-mile source) first: one page of each,
        // each narrowed to the customer's billing party.
        await waitFor(() => expect(hubCalls(web).map((c) => params(c.url))).toEqual([
            { stationType: "HUB", linkedPartyId: "p1", limit: "50" },
            { stationType: "SOC", linkedPartyId: "p1", limit: "50" },
        ]));
        await u.type(screen.getByPlaceholderText("Search..."), "หวยขวาง");
        // SPK890174 is past the first page by code, so the term has to reach the server: one request per kind.
        await waitFor(() => expect(hubCalls(web).filter((c) => params(c.url).q).map((c) => params(c.url))).toEqual([
            { q: "หวยขวาง", stationType: "HUB", linkedPartyId: "p1", limit: "50" },
            { q: "หวยขวาง", stationType: "SOC", linkedPartyId: "p1", limit: "50" },
        ]));
        await u.click(await screen.findByRole("option", { name: /SPK890174 — ห้วยขวาง10/ }));
        await waitFor(() => expect(source).toHaveTextContent("SPK890174 — ห้วยขวาง10"), { timeout: 3000 });

        await u.click(screen.getByRole("combobox", { name: "Destination (SOC)" }));
        await u.click(await screen.findByRole("option", { name: /SOCE — บัวโรย/ }));
        await u.click(screen.getByRole("button", { name: "Create Assignment" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(web.calls.find((c) => c.method === "POST")!.body).toMatchObject({ sourceHub: "SPK890174", destination: "SOCE", billingPartyId: "p1" });
        // A picked record labels its own code: no lookup request.
        expect(lookups(web)).toEqual([]);
    });

    it("task form: a place the chosen customer does not own is flagged, not rewritten", async () => {
        setup();
        // RC-01 is linked to nobody: a legacy task keeps it, and the form says so instead of clearing it.
        renderPage("/app/first-mile",
            <TaskFormDialog mode="edit" taskType="first_mile" task={task({ sourceHub: "RC-01", sourceHubId: "h4", source: place("RC-01") })}
                allowTypeSwitch={false} onClose={vi.fn()} />);
        expect(await screen.findByText("This place is not linked to the selected customer — pick again")).toBeInTheDocument();
        expect(await screen.findByRole("combobox", { name: "Pickup Point" })).toHaveTextContent("RC-01");
    });

    it("task form: a value outside the current page keeps its label (a lookup by code); a code not in the master shows as is", async () => {
        const web = setup();
        const t = task({ sourceHub: "HUB-059", isMultiDelivery: true, stops: [stop(1, "SOCE"), stop(2, "LEGACY-9")] });
        renderPage("/app/first-mile", <TaskFormDialog mode="edit" taskType="first_mile" task={t} allowTypeSwitch={false} onClose={vi.fn()} />);
        const source = await screen.findByRole("combobox", { name: "Pickup Point" });
        await waitFor(() => expect(source).toHaveTextContent("HUB-059 — ฮับ 59"));
        // Multi-drop: stop 1 stands for the destination, whose own field is hidden.
        expect(screen.queryByRole("combobox", { name: "Destination (SOC)" })).toBeNull();
        expect(screen.getByRole("combobox", { name: "Stop 1" })).toHaveTextContent("SOCE — บัวโรย");
        expect(screen.getByRole("combobox", { name: "Stop 2" })).toHaveTextContent("LEGACY-9");
        // One lookup per code (the destination and stop 1 share SOCE's).
        expect(lookups(web).sort()).toEqual(["/api/go/v1/hubs/HUB-059", "/api/go/v1/hubs/LEGACY-9", "/api/go/v1/hubs/SOCE"]);
        expect(hubCalls(web)).toEqual([]);

        // The first page by code (ALANG-A, HUB-000 ... HUB-048) does not hold HUB-059; the trigger still names it.
        const u = userEvent.setup();
        await u.click(source);
        expect(await screen.findByRole("option", { name: /HUB-048 — ฮับ 48/ })).toBeInTheDocument();
        expect(screen.queryByRole("option", { name: /HUB-059/ })).toBeNull();
        expect(source).toHaveTextContent("HUB-059 — ฮับ 59");
    });

    it("trip editor: the origin's lookup labels it and gives the job type; the destination searches on the server, SOCs first", async () => {
        const web = setup();
        web.on("GET", "/api/go/v1/trips/r1", () =>
            json(200, { data: tripDetail({ origin: "RC-01", originHubId: "h4", originPlace: place("RC-01"), destination: "ALANG-A",
                destinationHubId: "h1", destinationPlace: place("ALANG-A") }) }));
        web.on("PATCH", "/api/go/v1/trips/r1", () => json(200, { data: tripDetail() }));
        const onClose = vi.fn();
        renderPage("/app/driver-monitor", <TripEditDialog tripId="r1" onClose={onClose} />);
        const origin = await screen.findByRole("combobox", { name: "Origin" });
        await waitFor(() => expect(origin).toHaveTextContent("RC-01 — ศูนย์คืนสินค้า"));
        // RC-01 is a SOC by its master record only (no SOCE/SOCN/SOCW code): line haul, from the lookup.
        expect(await screen.findByText("Line Haul")).toBeInTheDocument();
        expect(lookups(web).filter((u) => u.endsWith("/RC-01"))).toHaveLength(1);

        const u = userEvent.setup();
        await u.click(screen.getByRole("combobox", { name: "Destination" }));
        await waitFor(() => expect(hubCalls(web).map((c) => params(c.url).stationType)).toEqual(["SOC", "HUB"]));
        await u.type(screen.getByPlaceholderText("Search..."), "หวยขวาง๑๐");
        await u.click(await screen.findByRole("option", { name: /SPK890174 — ห้วยขวาง10/ }));
        await u.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(web.calls.find((c) => c.method === "PATCH")!.body).toEqual({ destination: "SPK890174" });
    });
});

describe("job-assign import: a later type's failure keeps the earlier type's results", () => {
    it("FM created, LH fails once: the FM rows leave the list; Import again posts LH only, under the same key", async () => {
        const web = setup();
        const header = ["FM/LH (ชนิดงาน)", "Date (วัน)", "Pickup Location (จุดรับงาน)", "Destination (ปลายทาง)", "Time (เวลา)", "Customer (ลูกค้า)"];
        sheet.rows = [header, ["FM", "12/10/2026", "ALANG-A", "SOCE", "09:00", "CJSF"], ["FM", "12/10/2026", "ALANG-A", "SOCN", "09:30", "CJSF"],
            ["LH", "12/10/2026", "SOCE", "HUB-001", "10:00", "CJSF"], ["LH", "12/10/2026", "SOCN", "HUB-002", "11:00", "CJSF"]];
        const posted: { type: string; rows: number; key: string | undefined }[] = [];
        let lhFails = 1;
        web.on("POST", "/api/go/v1/tasks/import", (c) => {
            const b = c.body as { taskType: string; rows: unknown[]; dryRun: boolean };
            posted.push({ type: b.taskType, rows: b.rows.length, key: c.headers["idempotency-key"] });
            if (b.taskType === "line_haul" && lhFails-- > 0) return goErr(503, "unavailable");
            return json(200, { data: { created: b.rows.map((_, i) => ({ row: i + 1, id: `${b.taskType}-${i}`, taskNo: `${b.taskType}-${i}` })), errors: [],
                dryRun: false } });
        });
        renderPage("/app/job-assign", <TaskImportDialog kind="all" onClose={vi.fn()} />);
        const u = userEvent.setup();
        // Nothing about customers is read before the sheet is.
        await screen.findByRole("button", { name: /Click to Upload/ });
        expect(web.count("GET", "/api/go/v1/customers")).toBe(0);
        await u.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["x"], "jobs.xlsx"));
        expect(await screen.findByText(/4 records/i)).toBeInTheDocument();
        // The one customer cell is one server search (UI2C), not a read of every customer; the rows' pickers
        // are labelled from that page.
        expect(web.calls.filter((c) => c.url.startsWith("/api/go/v1/customers")).map((c) => params(c.url))).toEqual([{ fields: "minimal", q: "CJSF", limit: "50" }]);
        expect(screen.getAllByRole("combobox", { name: /^Customer \d$/ }).map((b) => b.textContent)).toEqual(Array(4).fill("CJCJSF"));

        await u.click(screen.getByRole("button", { name: "Upload" }));
        expect(await screen.findByText(/2 task\(s\) were imported before the error/)).toBeInTheDocument();
        expect(posted.map((p) => [p.type, p.rows])).toEqual([["first_mile", 2], ["line_haul", 2]]);
        // The FM rows left the list: only the two LH rows remain.
        await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(3));

        await u.click(screen.getByRole("button", { name: "Upload" }));
        await waitFor(() => expect(posted).toHaveLength(3));
        expect(posted[2]).toMatchObject({ type: "line_haul", rows: 2 });
        // The same LH group keeps its Idempotency-Key, so a lost answer replays instead of writing again.
        expect(posted[2].key).toBe(posted[1].key);
        expect(posted.filter((p) => p.type === "first_mile")).toHaveLength(1);
    });
});

describe("import: each column maps to one field, a missing origin or destination is named", () => {
    const upload = (name: string) =>
        userEvent.setup().upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["x"], name));

    it("a legacy Job Assign sheet sends the pickup place as the origin (not the actual pickup) and says which row has none", async () => {
        const web = setup();
        sheet.rows = [
            ["FM/LH (ชนิดงาน)", "Date (วันแผนงาน)", "Actual pickup (วันเวลารับงานจริง)", "Pickup Location (จุดรับงาน)", "Destination (ปลายทาง)", "Customer (ลูกค้า: รหัส/ชื่อ)"],
            ["FM", "12/10/2026", "12/10/2026 15:30", "ALANG-A", "SOCE", "CJSF"],
            ["FM", "12/10/2026", "12/10/2026 16:00", "", "SOCN", "CJSF"],
        ];
        const posted: Record<string, unknown>[][] = [];
        web.on("POST", "/api/go/v1/tasks/import", (c) => {
            posted.push((c.body as { rows: Record<string, unknown>[] }).rows);
            return json(200, { data: { created: [{ row: 1 }],
                errors: [{ row: 2, code: "invalid_argument", fields: [{ field: "sourceHub", reason: "required" }] }], dryRun: true } });
        });
        renderPage("/app/job-assign", <TaskImportDialog kind="all" onClose={vi.fn()} />);
        await screen.findByRole("button", { name: /Click to Upload/ });
        await upload("jobs.xlsx");
        expect(await screen.findByText(/2 records/i)).toBeInTheDocument();
        const rows = screen.getAllByRole("row");
        // Before Check: the row without a pickup place shows no origin, and says so.
        expect(within(rows[1]).getByText("ALANG-A")).toBeInTheDocument();
        expect(within(rows[2]).getByText("Unknown")).toBeInTheDocument();
        expect(within(rows[2]).getByText("No origin (check the pickup/origin column)")).toBeInTheDocument();

        await userEvent.setup().click(screen.getByRole("button", { name: "Check" }));
        await waitFor(() => expect(posted).toHaveLength(1));
        expect(posted[0][0]).toMatchObject({ sourceHub: "ALANG-A", destination: "SOCE" });
        // The actual pickup column is neither the origin nor the time.
        expect(posted[0][0].time).toBeUndefined();
        // The empty origin is left out of the row (compactBody), so Go answers `sourceHub: required`.
        expect(posted[0][1]).toMatchObject({ destination: "SOCN" });
        expect(posted[0][1]).not.toHaveProperty("sourceHub");
        // Go's `sourceHub: required` reads as the same words, not the raw field name.
        await waitFor(() => expect(within(screen.getAllByRole("row")[1]).getByText("Valid")).toBeInTheDocument());
        expect(within(screen.getAllByRole("row")[2]).getByText("No origin (check the pickup/origin column)")).toBeInTheDocument();
        expect(screen.queryByText(/sourceHub:/)).not.toBeInTheDocument();
    });

    it("a Line Haul sheet takes the destination from Destination Hub, not from Source SOC", async () => {
        const web = setup();
        sheet.rows = [
            ["Date (วัน)", "Source SOC (ต้นทาง)", "Destination Hub (ปลายทาง)", "Time (เวลา)", "Customer (ลูกค้า: รหัส/ชื่อ)"],
            ["12/10/2026", "SOCE", "HUB-001", "10:00", "CJSF"],
        ];
        const posted: Record<string, unknown>[][] = [];
        web.on("POST", "/api/go/v1/tasks/import", (c) => {
            posted.push((c.body as { rows: Record<string, unknown>[] }).rows);
            return json(200, { data: { created: [{ row: 1 }], errors: [], dryRun: true } });
        });
        renderPage("/app/line-haul", <TaskImportDialog kind="line_haul" onClose={vi.fn()} />);
        await screen.findByRole("button", { name: /Click to Upload/ });
        await upload("lh.xlsx");
        expect(await screen.findByText(/1 records/i)).toBeInTheDocument();
        await userEvent.setup().click(screen.getByRole("button", { name: "Check" }));
        await waitFor(() => expect(posted).toHaveLength(1));
        expect(posted[0][0]).toMatchObject({ sourceHub: "SOCE", destination: "HUB-001", time: "10:00" });
    });
});

describe("import: the actual pickup and the driver cells reach Go, the matched driver is shown", () => {
    it("reads an actual-pickup cell as the sheet's Bangkok wall clock, and sends unreadable text as typed", () => {
        const serial = () => ({ y: 2026, m: 10, d: 12, H: 8, M: 15, S: 30.4 });
        expect(cellDateTime(46307.34, serial)).toBe("2026-10-12T08:15:30+07:00");
        expect(cellDateTime("12/10/2026 08:15")).toBe("2026-10-12T08:15:00+07:00");
        expect(cellDateTime("2/3/2026 8.05")).toBe("2026-03-02T08:05:00+07:00");
        expect(cellDateTime("12/10/2026")).toBe("2026-10-12T00:00:00+07:00");
        expect(cellDateTime("2026-10-12 08:15")).toBe("2026-10-12T08:15:00+07:00");
        expect(cellDateTime("2026-10-12T01:15:00Z")).toBe("2026-10-12T01:15:00Z");
        expect(cellDateTime("  ")).toBe("");
        expect(cellDateTime(null)).toBe("");
        expect(cellDateTime("พรุ่งนี้เช้า")).toBe("พรุ่งนี้เช้า");
        expect(actualPickupLabel("2026-10-12T08:15:00+07:00")).toBe("12/10/2026 08:15");
        expect(actualPickupLabel("พรุ่งนี้เช้า")).toBeNull();
    });

    it("sends actualPickupAt, driverPhone and driverName; Check shows the matched driver, an unknown one, and none", async () => {
        const web = setup();
        sheet.rows = [
            ["Date (วัน)", "Pickup Location (จุดรับงาน)", "Destination (ปลายทาง)", "Customer (ลูกค้า: รหัส/ชื่อ)",
                "Actual pickup (วันเวลารับงานจริง)", "Driver Name (คนขับ)", "Driver Phone (เบอร์)"],
            ["12/10/2026", "ALANG-A", "SOCE", "CJSF", "12/10/2026 08:15", "ทิวา พันธนา", "081-469-6727"],
            ["12/10/2026", "ALANG-A", "SOCN", "CJSF", "", "", "0899999999"],
            ["12/10/2026", "ALANG-A", "SOCN", "CJSF", "", "", ""],
        ];
        const posted: Record<string, unknown>[][] = [];
        web.on("POST", "/api/go/v1/tasks/import", (c) => {
            posted.push((c.body as { rows: Record<string, unknown>[] }).rows);
            return json(200, { data: { created: [{ row: 1, driver: { id: "d1", name: "ทิวา พันธนา", by: "phone" } }, { row: 3 }],
                errors: [{ row: 2, code: "invalid_argument", fields: [{ field: "driverPhone", reason: "not_found" }] }], dryRun: true } });
        });
        renderPage("/app/first-mile", <TaskImportDialog kind="first_mile" onClose={vi.fn()} />);
        await screen.findByRole("button", { name: /Click to Upload/ });
        await userEvent.setup().upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["x"], "fm.xlsx"));
        expect(await screen.findByText(/3 records/i)).toBeInTheDocument();
        // Before Check: the actual pickup as read and the driver as typed.
        let rows = screen.getAllByRole("row");
        expect(within(rows[0]).getByText("Actual pickup")).toBeInTheDocument();
        expect(within(rows[1]).getByText("12/10/2026 08:15")).toBeInTheDocument();
        expect(within(rows[1]).getByText("ทิวา พันธนา · 081-469-6727")).toBeInTheDocument();
        expect(within(rows[3]).getByText("No driver yet")).toBeInTheDocument();

        await userEvent.setup().click(screen.getByRole("button", { name: "Check" }));
        await waitFor(() => expect(posted).toHaveLength(1));
        expect(posted[0][0]).toMatchObject({ actualPickupAt: "2026-10-12T08:15:00+07:00", driverPhone: "081-469-6727", driverName: "ทิวา พันธนา" });
        // The time is not derived from the actual pickup (Go and the board read the actual pickup first, ADR 0028).
        expect(posted[0][0].time).toBeUndefined();
        expect(posted[0][1]).toMatchObject({ driverPhone: "0899999999" });
        expect(posted[0][1]).not.toHaveProperty("actualPickupAt");
        expect(posted[0][1]).not.toHaveProperty("driverName");
        expect(posted[0][2]).not.toHaveProperty("driverPhone");
        expect(posted[0][2]).not.toHaveProperty("driverName");
        // The import never asks for notify: an assigned row always notifies its driver.
        expect(web.calls.find((c) => c.url === "/api/go/v1/tasks/import")?.body).not.toHaveProperty("notify");

        await waitFor(() => expect(within(screen.getAllByRole("row")[1]).getByText("Valid")).toBeInTheDocument());
        rows = screen.getAllByRole("row");
        expect(within(rows[1]).getByText("ทิวา พันธนา")).toBeInTheDocument();
        // The unknown driver reads as words in the driver column and the status, never as the raw field name.
        expect(within(rows[2]).getByText("0899999999 — Driver not found (check phone/name)")).toBeInTheDocument();
        expect(within(rows[2]).getByText("Driver not found (check phone/name)")).toBeInTheDocument();
        expect(screen.queryByText(/driverPhone:/)).not.toBeInTheDocument();
        expect(within(rows[3]).getByText("No driver yet")).toBeInTheDocument();
    });
});
