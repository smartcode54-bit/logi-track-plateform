import type { ImportColumnSpec } from "@/lib/importColumns";

/**
 * Column lookup for the First Mile and Line Haul imports (TaskImportDialog kind first_mile / line_haul). Order matters: a
 * field listed earlier takes its column first.
 *
 * - `actual` claims the "Actual pickup (วันเวลารับงานจริง)" column of a Job Assign sheet so its
 *   date-time never reads as the pickup place ("pickup") or the time ("เวลา"); it becomes the task's
 *   actual pickup.
 * - `sourceHub` is resolved before `destination`, so the Line Haul template's "Source SOC (ต้นทาง)"
 *   is taken as the origin before the loose "soc" term could make it the destination too.
 */
export const TASK_IMPORT_COLUMNS = [
    ["actual", ["actual", "รับงานจริง", "รับจริง"]],
    ["date", ["วันแผน", "plan", "date", "วัน"]],
    ["note", ["note", "หมายเหตุ"]],
    ["sourceHub", ["pickup location", "จุดรับงาน", "source", "ต้นทาง", "hub", "pickup"]],
    ["destination", ["destination", "ปลายทาง", "soc"]],
    ["time", ["time", "เวลา"]],
    ["customer", ["customer", "ลูกค้า", "บริษัท"]],
    ["jobCategory", ["job category", "jobcategory", "ประเภทงาน", "หลัก/เสริม"]],
    ["truckType", ["truck type", "ประเภทรถ", "platetype"]],
    ["licensePlate", ["license", "ทะเบียน"]],
    ["shipmentId", ["shipment", "เลขงาน", "id"]],
    ["driverPhone", ["phone", "tel", "เบอร์"]],
    ["driverName", ["driver", "คนขับ", "name"]],
] as const satisfies ImportColumnSpec<string>;

/**
 * Column lookup for the Job Assign import (TaskImportDialog kind all). Order matters: a field listed earlier takes its column
 * first, so the narrow headers (Actual pickup, Driver Phone) are claimed before the loose terms
 * ("pickup", "driver", "name", "id") could reach them.
 */
export const JOB_ASSIGN_IMPORT_COLUMNS = [
    ["taskType", ["fm/lh", "fmlh", "ชนิดงาน"]],
    ["actual", ["actual", "รับงานจริง", "รับจริง"]],
    ["date", ["วันแผน", "plan", "date", "วัน"]],
    ["note", ["note", "หมายเหตุ"]],
    ["sourceHub", ["pickup location", "จุดรับงาน", "source", "ต้นทาง", "hub", "pickup"]],
    ["destination", ["destination", "ปลายทาง", "soc"]],
    ["customer", ["customer", "ลูกค้า", "บริษัท"]],
    ["jobCategory", ["job category", "jobcategory", "หลัก/เสริม"]],
    ["truckType", ["truck type", "ประเภทรถ", "platetype"]],
    ["licensePlate", ["license", "ทะเบียน"]],
    ["shipmentId", ["shipment", "เลขงาน", "id"]],
    ["driverPhone", ["phone", "tel", "เบอร์"]],
    ["driverName", ["driver", "คนขับ", "name"]],
] as const satisfies ImportColumnSpec<string>;
