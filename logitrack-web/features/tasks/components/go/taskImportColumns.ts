import type { ImportColumnSpec } from "@/lib/importColumns";

/**
 * Column lookup for the Go board import (first-mile, line-haul and job-assign; `TaskImportDialog`). It reads the
 * Go template and the legacy First Mile / Line Haul / Job Assign templates alike. Order matters: a field listed
 * earlier takes its column first, and each column goes to one field.
 *
 * - `actual` claims "Actual pickup (วันเวลารับงานจริง)" of a Job Assign sheet so its date-time never reads as the
 *   pickup place ("pickup") or the time ("เวลา"); the dialog sends it as `actualPickupAt` (ADR 0028).
 * - `sourceHub` is resolved before `destination`, so the Line Haul template's "Source SOC (ต้นทาง)" is the origin
 *   before the loose "soc" term could make it the destination too.
 * - `taskNo` keeps the dialog's own terms (no loose "id": a "Driver ID" column is no shipment number).
 * - `driverPhone` goes before `driverName`, so "Driver Phone (เบอร์)" is the phone before the loose "driver" term
 *   reaches it; `driverName` tries "driver name" first, so a "Driver ID" column before it is not the name. Unlike
 *   main's Job Assign list there is no bare "name" term: a column left over by another field ("Destination Name"
 *   beside "Destination Code") would become the driver and reject every row. Go matches both cells to a driver
 *   (`POST /v1/tasks/import`, phone first).
 */
export const TASK_IMPORT_COLUMNS = [
    ["taskType", ["fm/lh", "fmlh", "ชนิดงาน"]],
    ["actual", ["actual", "รับงานจริง", "รับจริง"]],
    ["date", ["วันแผน", "plan", "date", "วัน"]],
    ["note", ["note", "หมายเหตุ"]],
    ["sourceHub", ["pickup location", "จุดรับงาน", "source", "ต้นทาง", "hub", "pickup"]],
    ["destination", ["destination", "ปลายทาง", "soc"]],
    ["time", ["time", "เวลา"]],
    ["customer", ["customer", "ลูกค้า", "บริษัท"]],
    ["jobCategory", ["job category", "jobcategory", "ประเภทงาน", "หลัก/เสริม"]],
    ["truckType", ["truck type", "ประเภทรถ", "platetype"]],
    ["plate", ["license", "ทะเบียน"]],
    ["taskNo", ["shipment", "เลขงาน"]],
    ["driverPhone", ["phone", "tel", "เบอร์"]],
    ["driverName", ["driver name", "คนขับ", "driver"]],
] as const satisfies ImportColumnSpec<string>;
