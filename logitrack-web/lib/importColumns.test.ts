import { describe, expect, it } from "vitest";
import { cellText, resolveImportColumns, type ImportColumnSpec } from "./importColumns";
import { TASK_IMPORT_COLUMNS } from "@/features/tasks/components/go/taskImportColumns";

// The Go board's own template (TaskImportDialog downloadTemplate, kind "all").
const GO_HEADERS = [
    "FM/LH (ชนิดงาน)",
    "Date (วัน)",
    "Pickup Location (จุดรับงาน)",
    "Destination (ปลายทาง)",
    "Time (เวลา)",
    "Actual pickup (วันเวลารับงานจริง)",
    "Customer (ลูกค้า: รหัส/ชื่อ)",
    "Job Category (ประเภทงาน: หลัก/เสริม)",
    "Truck Type (ประเภทรถ)",
    "Shipment ID (เลขงาน)",
    "License Plate (ทะเบียน)",
    "Driver Name (คนขับ)",
    "Driver Phone (เบอร์)",
    "Note (หมายเหตุ)",
];
// The legacy Job Assign template (main): the file that put date serials into จุดรับงาน.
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
// The legacy Line Haul template (main).
const LINE_HAUL_HEADERS = [
    "Date (วัน)",
    "Source SOC (ต้นทาง)",
    "Destination Hub (ปลายทาง)",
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

describe("TASK_IMPORT_COLUMNS", () => {
    it("maps the Go template", () => {
        expect(resolveImportColumns(GO_HEADERS, TASK_IMPORT_COLUMNS)).toEqual({
            taskType: 0,
            date: 1,
            sourceHub: 2,
            destination: 3,
            time: 4,
            actual: 5,
            customer: 6,
            jobCategory: 7,
            truckType: 8,
            taskNo: 9,
            plate: 10,
            driverName: 11,
            driverPhone: 12,
            note: 13,
        });
    });

    it("reads a Job Assign sheet without taking the actual pickup as the place or the time", () => {
        // The old lookup took the first header containing "pickup" (and "เวลา"): Actual pickup.
        const cols = resolveImportColumns(JOB_ASSIGN_HEADERS, TASK_IMPORT_COLUMNS);
        expect(cols).toMatchObject({ taskType: 0, date: 1, actual: 2, sourceHub: 3, destination: 4, customer: 5, jobCategory: 6,
            driverName: 10, driverPhone: 11 });
        expect(cols.time).toBeUndefined();
    });

    it("reads a Line Haul sheet without taking Source SOC as the destination", () => {
        // The old lookup took the first header containing "soc" for the destination: Source SOC.
        const cols = resolveImportColumns(LINE_HAUL_HEADERS, TASK_IMPORT_COLUMNS);
        expect(cols).toMatchObject({ date: 0, sourceHub: 1, destination: 2, time: 3, driverName: 9, driverPhone: 10 });
    });

    it("takes the driver's phone and name from their own columns, never from a Driver ID or a leftover name", () => {
        // "Driver Phone" holds "driver" too: the phone is claimed first. "Driver ID" before "Driver Name" is no name.
        expect(resolveImportColumns(["Driver ID", "Driver Name", "Driver Phone"], TASK_IMPORT_COLUMNS)).toMatchObject({
            driverName: 1, driverPhone: 2 });
        expect(resolveImportColumns(["ชื่อคนขับ", "เบอร์โทร"], TASK_IMPORT_COLUMNS)).toMatchObject({ driverName: 0, driverPhone: 1 });
        // A second destination column is left over: with no bare "name" term it never becomes the driver.
        const cols = resolveImportColumns(["Destination Code", "Destination Name"], TASK_IMPORT_COLUMNS);
        expect(cols.destination).toBe(0);
        expect(cols.driverName).toBeUndefined();
    });

    it("takes no shipment number from a column that only says id", () => {
        expect(resolveImportColumns(["Driver ID", "Pickup"], TASK_IMPORT_COLUMNS).taskNo).toBeUndefined();
    });
});

describe("resolveImportColumns", () => {
    it("leaves a field out when no column is left for it", () => {
        const cols = resolveImportColumns(["Actual pickup"], TASK_IMPORT_COLUMNS);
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

describe("cellText", () => {
    it("turns numbers into text and blanks into undefined", () => {
        expect(cellText(46354.375)).toBe("46354.375");
        expect(cellText("  สาทร05 ")).toBe("สาทร05");
        expect(cellText("   ")).toBeUndefined();
        expect(cellText(null)).toBeUndefined();
    });
});
