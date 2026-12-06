import { describe, expect, it } from "vitest";
import { cellText, resolveImportColumns, type ImportColumnSpec } from "./importColumns";
import { JOB_ASSIGN_IMPORT_COLUMNS, TASK_IMPORT_COLUMNS } from "@/features/tasks/utils/importColumns";

// Header row of the Job Assign template (the file that put date serials into จุดรับงาน).
const JOB_ASSIGN_HEADERS = [
    "FM/LH (ชนิดงาน)",
    "Date (วันแผนงาน)",
    "Actual pickup (วันเวลารับงานจริง)",
    "Pickup Location (จุดรับงาน)",
    "Destination (ปลายทาง)",
    "Customer (ลูกค้า: รหัส/ชื่อ)",
    "Job Category (หลัก/เสริม)",
    "Truck Type (ประเภทรถ)",
    "Shipment ID (เลขงาน)",
    "License Plate (ทะเบียน)",
    "Driver Name (คนขับ)",
    "Driver Phone (เบอร์)",
    "Note (หมายเหตุ)",
];

describe("resolveImportColumns", () => {
    it("maps the Job Assign template without two fields sharing a column", () => {
        const cols = resolveImportColumns(JOB_ASSIGN_HEADERS, JOB_ASSIGN_IMPORT_COLUMNS);
        expect(cols).toEqual({
            taskType: 0,
            date: 1,
            actual: 2,
            sourceHub: 3,
            destination: 4,
            customer: 5,
            jobCategory: 6,
            truckType: 7,
            shipmentId: 8,
            licensePlate: 9,
            driverName: 10,
            driverPhone: 11,
            note: 12,
        });
    });

    it("finds the pickup place even when the actual-pickup column comes first", () => {
        const cols = resolveImportColumns(["Actual pickup", "Pickup"], JOB_ASSIGN_IMPORT_COLUMNS);
        expect(cols.actual).toBe(0);
        expect(cols.sourceHub).toBe(1);
    });

    it("leaves a field out when no column is left for it", () => {
        const cols = resolveImportColumns(["Actual pickup"], JOB_ASSIGN_IMPORT_COLUMNS);
        expect(cols.actual).toBe(0);
        expect(cols.sourceHub).toBeUndefined();
    });

    it("tries terms in order before falling back to a looser one", () => {
        const spec: ImportColumnSpec<"a"> = [["a", ["exact", "ex"]]];
        expect(resolveImportColumns(["ex", "exact"], spec).a).toBe(1);
    });

    it("tolerates blank and non-string header cells", () => {
        const spec: ImportColumnSpec<"a"> = [["a", ["x"]]];
        expect(resolveImportColumns([undefined, 5, null, "X"], spec).a).toBe(3);
    });
});

// Header rows of the First Mile and Line Haul templates (both dialogs use TASK_IMPORT_COLUMNS).
const FIRST_MILE_HEADERS = [
    "Date (วัน)",
    "Pickup Location (จุดรับงาน)",
    "Destination (ปลายทาง)",
    "Time (เวลา)",
    "Customer (ลูกค้า: รหัส/ชื่อ)",
    "Job Category (ประเภทงาน: หลัก/เสริม)",
    "Truck Type (ประเภทรถ)",
    "Shipment ID (เลขงาน)",
    "License Plate (ทะเบียน)",
    "Driver Name (คนขับ)",
    "Driver Phone (เบอร์)",
    "Note (หมายเหตุ)",
];
const LINE_HAUL_HEADERS = FIRST_MILE_HEADERS.map((h) =>
    h === "Pickup Location (จุดรับงาน)" ? "Source SOC (ต้นทาง)" : h === "Destination (ปลายทาง)" ? "Destination Hub (ปลายทาง)" : h
);
const TEMPLATE_COLUMNS = {
    date: 0,
    sourceHub: 1,
    destination: 2,
    time: 3,
    customer: 4,
    jobCategory: 5,
    truckType: 6,
    shipmentId: 7,
    licensePlate: 8,
    driverName: 9,
    driverPhone: 10,
    note: 11,
};

describe("TASK_IMPORT_COLUMNS", () => {
    it("maps the First Mile template", () => {
        expect(resolveImportColumns(FIRST_MILE_HEADERS, TASK_IMPORT_COLUMNS)).toEqual(TEMPLATE_COLUMNS);
    });

    it("maps the Line Haul template without reading Source SOC as the destination", () => {
        // The old lookup took the first header containing "soc" for the destination: Source SOC.
        expect(resolveImportColumns(LINE_HAUL_HEADERS, TASK_IMPORT_COLUMNS)).toEqual(TEMPLATE_COLUMNS);
    });

    it("never takes a leftover name column for the driver", () => {
        // destination claims "Destination Code"; a bare "name" term would then make "Destination Name" the driver.
        const headers = ["Date", "Pickup Location", "Destination Code", "Destination Name", "Driver Phone"];
        for (const spec of [TASK_IMPORT_COLUMNS, JOB_ASSIGN_IMPORT_COLUMNS]) {
            const cols = resolveImportColumns(headers, spec);
            expect(cols.destination).toBe(2);
            expect(cols.driverPhone).toBe(4);
            expect(cols.driverName).toBeUndefined();
        }
    });

    it("still finds a driver column headed Driver, คนขับ or ชื่อคนขับ", () => {
        for (const header of ["Driver", "คนขับ", "ชื่อคนขับ"]) {
            expect(resolveImportColumns(["Date", header], TASK_IMPORT_COLUMNS).driverName).toBe(1);
            expect(resolveImportColumns(["Date", header], JOB_ASSIGN_IMPORT_COLUMNS).driverName).toBe(1);
        }
    });

    it("reads a Job Assign sheet without taking the actual pickup as the place or the time", () => {
        const cols = resolveImportColumns(JOB_ASSIGN_HEADERS, TASK_IMPORT_COLUMNS);
        expect(cols.actual).toBe(2);
        expect(cols.date).toBe(1);
        expect(cols.sourceHub).toBe(3);
        expect(cols.destination).toBe(4);
        expect(cols.time).toBeUndefined();
    });
});

describe("cellText", () => {
    it("turns numbers into text and blanks into undefined", () => {
        expect(cellText(46354.375)).toBe("46354.375");
        expect(cellText("  สาทร05 ")).toBe("สาทร05");
        expect(cellText("   ")).toBeUndefined();
        expect(cellText(null)).toBeUndefined();
    });
});
