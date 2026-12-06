import { describe, expect, it } from "vitest";
import { computePnl } from "@/lib/pnlCompute";
import { toPnlMonthSources, type PnlSourcesDTO } from "./pnlSources";

// The shape GET /v1/pnl/sources serves (internal/pnl/sources.go): PostgreSQL vocabulary (lower-case statuses,
// uuid driver ids, `insurance-claim` already folded by Go) and ISO instants. The compute must read it as it read
// main's Firestore rows.
const dto = (): PnlSourcesDTO => ({
    trips: [{
        id: "trip-1", status: "delivered", truckId: "truck-own", driverId: "drv-1", driverName: "สมชาย ใจดี",
        customerId: "party-1", customerName: "CJ Super Fresh", revenueThb: 1500,
        checkInAt: "2026-11-10T01:30:00Z", deliveredAt: "2026-11-10T05:30:00Z", originCode: "HUBA",
        destinationCodes: ["SOCE"], isMultiDrop: false, vehicleClass: "6WH", jobCategory: "PRIMARY", hasTask: true,
        helperDriverIds: [], taskDate: "2026-11-10T00:30:00Z",
    }, {
        id: "trip-sub", status: "delivered", truckId: "truck-carrier", revenueThb: 900,
        checkInAt: "2026-11-11T01:30:00Z", originCode: "HUBA", destinationCodes: ["SOCE"], isMultiDrop: false,
        hasTask: true, helperDriverIds: [],
    }],
    standbys: [],
    helperTasks: [],
    trucks: [
        { id: "truck-own", plate: "70-0001", ownershipType: "own", truckStatus: "insurance-claim" },
        { id: "truck-carrier", plate: "70-0002", ownershipType: "own", subcontractorId: "tenant-a", truckStatus: "active" },
    ],
    distances: [
        { table: "hub_soc", hubId: "HUBA", socId: "SOCE", distanceKm: 30 },
        { table: "soc_hub", hubId: "HUBA", socId: "SOCE", distanceKm: 32 },
    ],
    fuelRows: [
        { id: "f0", truckId: "truck-own", date: "2026-10-30T03:00:00Z", amount: 3000, status: "approved", volumeLiters: 100, odometer: 120000 },
        { id: "f1", truckId: "truck-own", date: "2026-11-20T03:00:00Z", amount: 4000, status: "approved", volumeLiters: 120, odometer: 121000 },
    ],
    otherExpenses: [{ id: "toll", truckId: "truck-own", date: "2026-11-10T03:00:00Z", amount: 60, status: "approved", category: "toll" }],
    maintenance: [],
    renewals: [],
    rates: ([["driver_trip", 250], ["helper_day", 400], ["maint_service_km", 0.14], ["maint_tyre_km", 0.3]] as const).map(([kind, amountThb], i) => ({
        id: `rate-${i}`, kind, amountThb, effectiveFrom: "2026-01-01", note: null,
        createdAt: "2026-11-01T00:00:00Z", createdBy: null, createdByName: null, voided: false, voidedAt: null, voidedBy: null, voidedReason: null,
    })),
    fixedCosts: [],
    planBasisCustomerIds: ["party-1"],
    hubLabels: { HUBA: "ฮับเอ", SOCE: "บัวโรย" },
});

describe("toPnlMonthSources (GET /v1/pnl/sources -> PnlInputs)", () => {
    it("turns instants into Dates and leaves the rows the compute reads as they are", () => {
        const s = toPnlMonthSources(dto(), 2026, 11);
        expect(s.inputs.year).toBe(2026);
        expect(s.inputs.month).toBe(11);
        expect(s.inputs.trips[0].checkInAt).toEqual(new Date("2026-11-10T01:30:00Z"));
        expect(s.inputs.trips[0].deliveredAt).toBeInstanceOf(Date);
        expect(s.inputs.fuelRows[1].date).toEqual(new Date("2026-11-20T03:00:00Z"));
        expect(s.inputs.rates[0].createdAt).toEqual(new Date("2026-11-01T00:00:00Z"));
        expect(s.inputs.rates[0].note).toBeUndefined();
        expect(s.inputs.driverIdentity).toEqual({});
        expect(s.hubLabels.HUBA).toBe("ฮับเอ");
    });

    it("prices the own truck's trip on its job distance and leaves the carrier's truck out (ADR 0031 §2, §4)", () => {
        const s = toPnlMonthSources(dto(), 2026, 11);
        const r = computePnl({ ...s.inputs, now: new Date("2026-12-05T00:00:00Z") });
        const own = r.trips.find((t) => t.id === "trip-1");
        expect(own?.counted).toBe(true);
        expect(own?.jobKm).toBe(62);
        expect(own?.revenueThb).toBe(1500);
        expect(own?.driverPayThb).toBe(250);
        expect(r.trips.some((t) => t.id === "trip-sub")).toBe(false);
        expect(r.subcontractor).toEqual({ trips: 1, revenueThb: 900 });
        expect(r.flags.hasPlanBasisCustomer).toBe(true);
    });
});
