"use client";

/**
 * The boards' spreadsheet import over Go (T34; `POST /v1/tasks/import`, Appendix B §B.2.11). The browser reads the
 * sheet (xlsx loaded on the file pick, never with the page) and lets the user pick each row's customer (each
 * distinct customer cell is one server search, UI2C; the picker's value is the row's billing party); Go
 * validates every row as the legacy dialog did (the job-category cell, the plate against the fleet, the required
 * places and customer), numbers the tasks server-side (no `countTasksForDay` + 1, R10) and creates the valid ones.
 * "Check" is a dry run; "Import" writes. Job-assign reads an FM/LH column per row and sends one request per type:
 * each type's outcome applies as soon as its answer arrives (its created rows are marked and leave the list), so a
 * later type's failure never hides tasks already created and Import again never sends them twice; each type group
 * keeps its Idempotency-Key while its rows are unchanged, so a retry after a lost answer replays Go's stored one.
 */
import { useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { Check, Download, FileSpreadsheet, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";

import { useLanguage } from "@/context/language";
import { customerSearchQuery, hubPicksQuery, type CustomerPick, type HubPick } from "@/features/accounting/api/pickers.go";
import { CustomerPartySelect } from "@/components/entity-pickers";
import { fieldReasonText } from "@/lib/formServerErrors";
import { apiErrorText } from "@/lib/apiError";
import { goFetch, newIdempotencyKey } from "@/lib/goFetch";
import { queryKeys } from "@/lib/queryKeys";
import { cellText, resolveImportColumns } from "@/lib/importColumns";
import { matchImportDriver, normalizePhone, type DriverMatch, type MatchableDriver } from "@/lib/driverMatch";
import {
    expectedStationTypes,
    importPlaceStationType,
    resolveImportPlace,
    type ImportPlaceHub,
    type ImportPlaceResult,
} from "@/lib/importPlace";
import { JOB_ASSIGN_IMPORT_COLUMNS, TASK_IMPORT_COLUMNS } from "../../utils/importColumns";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime } from "@/features/accounting/components/go/shared";

import { IMPORT_MAX_ROWS, importTasks, type ImportResult, type ImportRowInput, type TaskBoardType, type TaskType } from "../../api/tasks.go";

interface SheetRow {
    /** The sheet's row number (1 = the first data row). */
    line: number;
    taskType: TaskType;
    date: string;
    time: string;
    /** The actual pickup instant (ISO), ADR 0028; "" none. */
    actualPickupAt: string;
    /** The place codes the sheet's text resolved to (lib/importPlace), "" when it did not; the text as typed. */
    sourceHub: string;
    destination: string;
    sourceRaw: string;
    destinationRaw: string;
    sourceLabel: string;
    destinationLabel: string;
    /** The driver the sheet's phone or name matched (lib/driverMatch): its id and name; "" none. */
    driverId: string;
    driverName: string;
    driverPhone: string;
    /** Why the row cannot be sent (a place or driver the dialog could not resolve); Go checks the rest. */
    issue?: string;
    customerCell: string;
    /** The customer's billing party (resolved from the cell, or picked); "" = none. */
    billingPartyId: string;
    jobCategory: string;
    truckType: string;
    plate: string;
    taskNo: string;
    note: string;
}

type RowResult = { ok: true; taskNo?: string } | { ok: false; text: string };

const pad = (n: number) => String(n).padStart(2, "0");

/** A date cell (an Excel serial, a `dd/MM/yyyy` text or an ISO day) as `yyyy-MM-dd`, else "". */
export function cellDay(raw: unknown, parseSerial?: (n: number) => { y: number; m: number; d: number } | null): string {
    if (raw == null || raw === "") return "";
    if (typeof raw === "number") {
        const dc = parseSerial?.(raw);
        return dc ? `${dc.y}-${pad(dc.m)}-${pad(dc.d)}` : "";
    }
    const s = String(raw).trim();
    const dmY = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(s);
    if (dmY) return `${dmY[3]}-${pad(Number(dmY[2]))}-${pad(Number(dmY[1]))}`;
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? "" : format(d, "yyyy-MM-dd");
}

/** A time cell (`HH:mm`, or an Excel day fraction) as `HH:mm`, else "". */
export function cellTime(raw: unknown): string {
    if (raw == null || raw === "") return "";
    if (typeof raw === "number") {
        const minutes = Math.round((raw % 1) * 24 * 60);
        return `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;
    }
    const m = /^(\d{1,2})[:.](\d{2})/.exec(String(raw).trim());
    return m ? `${pad(Number(m[1]))}:${m[2]}` : "";
}

type SerialParts = { y: number; m: number; d: number; H?: number; M?: number };

/**
 * A date-time cell (an Excel serial, `dd/MM/yyyy HH:mm` text or an ISO instant) as an ISO instant, read on the Bangkok
 * clock (the job's own wall time, whatever the browser's zone), else "".
 */
export function cellInstant(raw: unknown, parseSerial?: (n: number) => SerialParts | null): string {
    if (raw == null || raw === "") return "";
    const bkk = (y: number, mo: number, d: number, h = 0, mi = 0) =>
        `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:00+07:00`;
    if (typeof raw === "number") {
        const dc = parseSerial?.(raw);
        return dc ? new Date(bkk(dc.y, dc.m, dc.d, dc.H, dc.M)).toISOString() : "";
    }
    const s = String(raw).trim();
    const dmY = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T]+(\d{1,2})[:.](\d{2}))?/.exec(s);
    if (dmY) return new Date(bkk(+dmY[3], +dmY[2], +dmY[1], +(dmY[4] ?? 0), +(dmY[5] ?? 0))).toISOString();
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

/** A Go hub as `resolveImportPlace` reads one (the shape of the legacy hubs documents). */
const placeHub = (h: HubPick): ImportPlaceHub => ({
    "Hub Code": h.sourceId,
    "Hub Name": h.sourceNameEn,
    "Hub Name Th": h.sourceNameTh,
    station_type: h.stationType,
});

type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * A row's origin and destination as hub codes (main 37a89173: the sheet's text, a code, a name or "CODE - name", becomes
 * the code the task form stores, so the app and the billing links match it), checked against the job type's station
 * types (b541417a: FM HUB -> SOC, LH SOC -> HUB, the mobile loading page's rule). The first problem is the row's issue.
 */
export function resolveRowPlaces(row: Pick<SheetRow, "taskType" | "sourceRaw" | "destinationRaw">, hubs: readonly HubPick[], t: Translate) {
    const master = hubs.map(placeHub);
    const expected = expectedStationTypes(row.taskType === "line_haul" ? "LINE_HAUL" : "FIRST_MILE");
    const job = row.taskType === "line_haul" ? "LH" : "FM";
    const labelOf = (code: string) => {
        const h = hubs.find((x) => x.sourceId.trim() === code);
        return h?.sourceNameTh?.trim() || h?.sourceNameEn?.trim() || code;
    };
    const side = (raw: string, which: "source" | "destination") => {
        if (!raw) return { code: "", label: "", issue: t(`firstMile.import.${which}Missing`) };
        const r: ImportPlaceResult = resolveImportPlace(raw, master);
        if (r.kind !== "resolved") {
            return { code: "", label: "", issue: t(`firstMile.import.${which}${r.kind === "ambiguous" ? "Ambiguous" : "NotFound"}`, { value: raw }) };
        }
        const actual = importPlaceStationType(r.code, master);
        const issue = actual === expected[which] ? undefined
            : t(`firstMile.import.${which}TypeMismatch`, { place: labelOf(r.code), actual, job, expected: expected[which] });
        return { code: r.code, label: labelOf(r.code), issue };
    };
    const src = side(row.sourceRaw, "source");
    const dst = side(row.destinationRaw, "destination");
    return { sourceHub: src.code, sourceLabel: src.label, destination: dst.code, destinationLabel: dst.label, issue: src.issue ?? dst.issue };
}

/** The `GET /v1/drivers` fields the driver match reads. */
interface DriverRow {
    id: string;
    displayName?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    fullNameTh?: string | null;
    mobile?: string | null;
    status?: string | null;
}

/**
 * The drivers a sheet's phone and name cells match (main 77ac3300: the task gets the driver's id, so it reaches the app;
 * lib/driverMatch picks one active driver, phone first, and refuses a tie). Candidates come from Go's driver search, one
 * cached search per distinct cell: the phone's last four digits (contiguous whatever the stored spacing; the match
 * compares the whole normalised number) and the name. A search the caller may not run finds nobody.
 */
export async function matchSheetDrivers(client: QueryClient, cells: Iterable<{ phone: string; name: string }>) {
    const search = (q: string) =>
        client
            .fetchQuery({
                queryKey: queryKeys.drivers.list({ view: "import", q }),
                queryFn: ({ signal }) => goFetch<DriverRow[]>("/v1/drivers", { signal, query: { q, limit: 50 } }),
                staleTime: 60_000,
            })
            .catch(() => [] as DriverRow[]);
    const distinct = new Map<string, { phone: string; name: string }>();
    for (const c of cells) if (c.phone || c.name) distinct.set(`${c.phone}\u0000${c.name}`, c);
    const matched = await Promise.all([...distinct].map(async ([key, { phone, name }]) => {
        const terms = [normalizePhone(phone).slice(-4), name.trim()].filter((q) => q.length >= 2);
        const found = (await Promise.all(terms.map(search))).flat();
        const byId = new Map(found.map((d) => [d.id, d]));
        const candidates = [...byId.values()].map((d) => ({
            id: d.id, mobile: d.mobile, fullNameTh: d.fullNameTh, name: d.displayName, firstName: d.firstName, lastName: d.lastName,
            status: d.status === "on_duty" ? "on-duty" : d.status, // Go's vocabulary as lib/driverStatus reads it
            label: d.fullNameTh?.trim() || d.displayName?.trim() || `${d.firstName ?? ""} ${d.lastName ?? ""}`.trim() || d.id,
        }));
        return [key, matchImportDriver(candidates, phone, name)] as const;
    }));
    return new Map<string, DriverMatch<MatchableDriver & { label: string }>>(matched);
}

/** The FM/LH cell of job-assign: "LH" or "line" is line-haul, anything else first-mile (the legacy rule). */
export function cellTaskType(raw: unknown, fallback: TaskType): TaskType {
    const s = String(raw ?? "").trim().toUpperCase();
    if (!s) return fallback;
    return s.includes("LH") || s.includes("LINE") ? "line_haul" : "first_mile";
}

/** A customer cell (code or name, any case; a partial match last) to a customer. */
export function resolveCustomer(cell: string, list: CustomerPick[]): CustomerPick | undefined {
    const s = cell.trim().toUpperCase();
    if (!s) return undefined;
    return (
        list.find((c) => c.code.toUpperCase() === s) ||
        list.find((c) => c.name.toUpperCase() === s) ||
        list.find((c) => c.code.toUpperCase().includes(s) || c.name.toUpperCase().includes(s))
    );
}

/**
 * The billing party of each distinct customer cell: one picker search per cell (`q` = the cell; Go matches it
 * in the code or the name, the candidates `resolveCustomer` ranks), cached and shared with the pickers. A cell
 * that finds no customer, or one without a billing party, resolves to "" (the row's picker asks for one).
 */
export async function resolveCustomerCells(client: QueryClient, cells: Iterable<string>): Promise<Map<string, string>> {
    const distinct = [...new Set([...cells].map((c) => c.trim()).filter(Boolean))];
    const found = await Promise.all(
        distinct.map(async (cell) => {
            const page = await client.fetchQuery(customerSearchQuery(cell)).catch(() => [] as CustomerPick[]);
            return [cell, resolveCustomer(cell, page)?.billingPartyId ?? ""] as const;
        })
    );
    return new Map(found);
}

const isExampleNote = (note: string) => /ตัวอย่าง|example|ลบ|delete/i.test(note);

/** A preview place: the resolved place's name over its code, or the sheet's text in red when it did not resolve. */
function ImportPlace({ code, label, raw }: { code: string; label: string; raw: string }) {
    if (!code) return <span className="text-destructive">{raw || "—"}</span>;
    return (
        <span className="flex flex-col leading-tight">
            <span className="font-medium">{label || code}</span>
            {label && label !== code ? <span className="font-mono text-xs text-muted-foreground">{code}</span> : null}
        </span>
    );
}

export function TaskImportDialog({ kind, onClose }: { kind: TaskBoardType; onClose: () => void }) {
    const { t } = useLanguage();
    const client = useQueryClient();
    const fileRef = useRef<HTMLInputElement>(null);
    const [fileName, setFileName] = useState("");
    const [rows, setRows] = useState<SheetRow[]>([]);
    const [results, setResults] = useState<Record<number, RowResult>>({});
    const [checked, setChecked] = useState(false);
    const [busy, setBusy] = useState<"parse" | "check" | "import" | null>(null);
    const [error, setError] = useState<string | null>(null);
    const fallbackType: TaskType = kind === "line_haul" ? "line_haul" : "first_mile";
    // One Idempotency-Key per type group and body (a changed group, a new file, a new customer: a new key).
    const groupKeys = useRef(new Map<TaskType, { body: string; key: string }>());
    const groupKey = (type: TaskType, body: ImportRowInput[]): string => {
        const sig = JSON.stringify(body);
        const cur = groupKeys.current.get(type);
        if (cur && cur.body === sig) return cur.key;
        const key = newIdempotencyKey();
        groupKeys.current.set(type, { body: sig, key });
        return key;
    };

    const parse = async (file: File) => {
        setBusy("parse");
        setError(null);
        setResults({});
        setChecked(false);
        try {
            const XLSX = await import("xlsx");
            const wb = XLSX.read(await file.arrayBuffer());
            const sheet = wb.Sheets[wb.SheetNames[0]];
            const data = XLSX.utils.sheet_to_json(sheet, { header: 1 }) as unknown[][];
            // Each column goes to one field, the narrow headers first (main dfb6d9fe, b4925159): "pickup" never reads the
            // Actual pickup column as the place, "soc" never reads Line Haul's Source SOC as the destination.
            const cols: Partial<Record<string, number>> = resolveImportColumns(data[0] ?? [], kind === "all" ? JOB_ASSIGN_IMPORT_COLUMNS : TASK_IMPORT_COLUMNS);
            const cell = (r: unknown[], field: string) => (cols[field] === undefined ? undefined : r[cols[field]!]);
            const text = (r: unknown[], field: string) => cellText(cell(r, field)) ?? "";
            const serial = (n: number) => {
                const dc = XLSX.SSF.parse_date_code(n);
                return dc ? { y: dc.y, m: dc.m, d: dc.d, H: dc.H, M: dc.M } : null;
            };
            const hubs = await client.fetchQuery(hubPicksQuery);
            const out: SheetRow[] = [];
            data.slice(1).forEach((r, i) => {
                if (!Array.isArray(r) || r.every((x) => x == null || String(x).trim() === "")) return;
                const note = text(r, "note");
                if (isExampleNote(note)) return;
                const taskType = kind === "all" ? cellTaskType(cell(r, "taskType"), "first_mile") : fallbackType;
                const sourceRaw = text(r, "sourceHub");
                const destinationRaw = text(r, "destination");
                const places = resolveRowPlaces({ taskType, sourceRaw, destinationRaw }, hubs, t);
                const phone = text(r, "driverPhone");
                const name = text(r, "driverName");
                out.push({
                    line: i + 1,
                    taskType,
                    date: cellDay(cell(r, "date"), serial),
                    time: cellTime(cell(r, "time")),
                    actualPickupAt: cellInstant(cell(r, "actual"), serial),
                    ...places,
                    sourceRaw,
                    destinationRaw,
                    driverId: "",
                    driverName: name,
                    driverPhone: phone,
                    customerCell: text(r, "customer"),
                    billingPartyId: "",
                    jobCategory: text(r, "jobCategory"),
                    truckType: text(r, "truckType").toUpperCase(),
                    plate: text(r, "licensePlate"),
                    taskNo: text(r, "shipmentId"),
                    note,
                });
            });
            const kept = out.slice(0, IMPORT_MAX_ROWS);
            const parties = await resolveCustomerCells(client, kept.map((r) => r.customerCell));
            const drivers = await matchSheetDrivers(client, kept.map((r) => ({ phone: r.driverPhone, name: r.driverName })));
            for (const r of kept) {
                r.billingPartyId = parties.get(r.customerCell.trim()) ?? "";
                const m = drivers.get(`${r.driverPhone}\u0000${r.driverName}`);
                if (m?.kind === "matched") {
                    r.driverId = m.driver.id;
                    r.driverName = m.driver.label; // the driver's own record wins over what was typed
                } else if (m) {
                    // A named driver nobody (or more than one) matches rejects the row, like an unknown plate.
                    r.issue ??= t(m.kind === "ambiguous" ? "jobAssign.import.driverAmbiguous" : "jobAssign.import.driverNotFound");
                }
            }
            if (out.length > IMPORT_MAX_ROWS) setError(t("taskBoard.import.tooMany", { max: IMPORT_MAX_ROWS }));
            setRows(kept);
            setFileName(file.name);
        } catch {
            setError(t("firstMile.import.parseError"));
        } finally {
            setBusy(null);
        }
    };

    const downloadTemplate = async () => {
        const XLSX = await import("xlsx");
        const headers = kind === "all" ? [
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
        ] : [
            "Date (วัน)",
            "Pickup Location (จุดรับงาน)",
            "Destination (ปลายทาง)",
            "Time (เวลา)",
            "Customer (ลูกค้า: รหัส/ชื่อ)",
            "Job Category (ประเภทงาน: หลัก/เสริม)",
            "Truck Type (ประเภทรถ)",
            "Shipment ID (เลขงาน)",
            "License Plate (ทะเบียน)",
            "Note (หมายเหตุ)",
        ];
        const example = kind === "all" ? [
            "FM",
            format(new Date(), "dd/MM/yyyy"),
            `${format(new Date(), "dd/MM/yyyy")} 15:30`,
            "ALANG-A",
            "SOCE",
            "CJSF",
            "หลัก",
            "6WH",
            "",
            "70-1234",
            "สมชาย ใจดี",
            "0812345678",
            "*ตัวอย่าง — ลบแถวนี้ก่อน import",
        ] : [
            format(new Date(), "dd/MM/yyyy"),
            "ALANG-A",
            "SOCE",
            "15:00",
            "CJSF",
            "หลัก",
            "6WH",
            "",
            "70-1234",
            "*ตัวอย่าง — ลบแถวนี้ก่อน import",
        ];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, example]), "Template");
        XLSX.writeFile(wb, kind === "line_haul" ? "LineHaulTask_Template.xlsx" : kind === "all" ? "JobAssign_Template.xlsx" : "FirstMileTask_Template.xlsx");
    };

    const run = async (dryRun: boolean) => {
        setBusy(dryRun ? "check" : "import");
        setError(null);
        const next: Record<number, RowResult> = {};
        const createdLines = new Set<number>();
        let created = 0;
        let failed = false;
        try {
            for (const type of ["first_mile", "line_haul"] as const) {
                const group = rows.filter((r) => r.taskType === type && !r.issue);
                if (group.length === 0) continue;
                const body: ImportRowInput[] = group.map((r) => ({
                    date: r.date,
                    time: r.time || undefined,
                    actualPickupAt: r.actualPickupAt || undefined,
                    driverId: r.driverId || undefined,
                    sourceHub: r.sourceHub,
                    destination: r.destination,
                    billingPartyId: r.billingPartyId,
                    jobCategory: r.jobCategory || undefined,
                    truckType: r.truckType || undefined,
                    plate: r.plate || undefined,
                    taskNo: r.taskNo || undefined,
                    note: r.note || undefined,
                }));
                const out: ImportResult = await importTasks(type, body, dryRun, undefined, dryRun ? undefined : groupKey(type, body));
                for (const c of out.created) {
                    const line = group[c.row - 1].line;
                    next[line] = { ok: true, taskNo: c.taskNo };
                    created++;
                    if (!dryRun) createdLines.add(line);
                }
                for (const e of out.errors) {
                    const text = (e.fields ?? []).map((f) => `${f.field}: ${fieldReasonText(f.reason, t, f.params ?? {})}`).join("; ") || e.code;
                    next[group[e.row - 1].line] = { ok: false, text };
                }
            }
            for (const r of rows) if (r.issue) next[r.line] = { ok: false, text: r.issue };
            setChecked(true);
        } catch (e) {
            failed = true;
            const text = apiErrorText(e, t);
            setError(createdLines.size > 0 ? `${t("taskBoard.import.partial", { count: createdLines.size })} ${text}` : text);
        } finally {
            // What the answered groups did stays shown, whichever group failed after them.
            setResults(next);
            if (createdLines.size > 0) {
                if (!failed) toast.success(t("taskBoard.import.done", { count: created }));
                // The created rows leave the list, so a second "Import" never creates them twice.
                const left = rows.filter((r) => !createdLines.has(r.line));
                if (left.length === 0 && !failed) onClose();
                else setRows(left);
            }
            setBusy(null);
        }
    };

    const invalid = new Set([...Object.entries(results).filter(([, r]) => !r.ok).map(([line]) => Number(line)),
        ...rows.filter((r) => r.issue).map((r) => r.line)]).size;
    const setCustomer = (line: number, partyId: string) => {
        setRows((prev) => prev.map((r) => (r.line === line ? { ...r, billingPartyId: partyId } : r)));
        setChecked(false);
    };

    return (
        <Dialog open onOpenChange={(o) => !o && busy === null && onClose()}>
            <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-5xl">
                <DialogHeader>
                    <DialogTitle>{kind === "all" ? t("jobAssign.import.title") : t("firstMile.import.title")}</DialogTitle>
                    <DialogDescription>{kind === "all" ? t("jobAssign.import.description") : t("firstMile.import.description")}</DialogDescription>
                </DialogHeader>
                <div className="flex flex-wrap items-center gap-3">
                    <Button variant="outline" size="sm" onClick={() => void downloadTemplate()}>
                        <Download className="mr-2 h-4 w-4" />
                        {t("firstMile.import.downloadTemplate")}
                    </Button>
                    <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden"
                        onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void parse(f);
                            e.target.value = "";
                        }} />
                    <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={busy !== null}>
                        {busy === "parse" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
                        {t("firstMile.import.clickUpload")}
                    </Button>
                    {fileName ? (
                        <span className="flex items-center gap-1 text-sm text-muted-foreground">
                            <FileSpreadsheet className="h-4 w-4" />
                            {fileName} · {rows.length} {t("firstMile.import.recordsFound")}
                        </span>
                    ) : null}
                </div>
                {error ? (
                    <Alert variant="destructive">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                ) : null}
                {rows.length > 0 ? (
                    // One native scroll box for both axes with the header pinned (main a5d09bb0): the table's own overflow-x
                    // wrapper is off, so the horizontal bar sits at the bottom of the visible box, not after the last row.
                    <div className="max-h-[50vh] overflow-auto rounded border [&_[data-slot=table-container]]:overflow-visible [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-10 [&_thead_th]:bg-muted">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>{t("firstMile.import.table.row")}</TableHead>
                                    {kind === "all" ? <TableHead>{t("jobAssign.table.jobType")}</TableHead> : null}
                                    <TableHead>{t("firstMile.import.table.date")}</TableHead>
                                    <TableHead>{t("jobAssign.table.actualPickup")}</TableHead>
                                    <TableHead>{t("firstMile.import.table.source")}</TableHead>
                                    <TableHead>{t("firstMile.import.table.dest")}</TableHead>
                                    <TableHead>{t("firstMile.task.customer")}</TableHead>
                                    <TableHead>{t("firstMile.import.table.jobCategory")}</TableHead>
                                    <TableHead>{t("firstMile.import.table.truckType")}</TableHead>
                                    <TableHead>{t("firstMile.task.licensePlate")}</TableHead>
                                    <TableHead>{t("firstMile.import.table.taskId")}</TableHead>
                                    <TableHead>{t("jobAssign.import.table.driver")}</TableHead>
                                    <TableHead>{t("firstMile.import.table.status")}</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {rows.map((r) => {
                                    const res = results[r.line] ?? (r.issue ? { ok: false as const, text: r.issue } : undefined);
                                    return (
                                        <TableRow key={r.line} className={res && !res.ok ? "bg-destructive/5" : undefined}>
                                            <TableCell>{r.line}</TableCell>
                                            {kind === "all" ? <TableCell>{r.taskType === "line_haul" ? "LH" : "FM"}</TableCell> : null}
                                            <TableCell>{r.date || "—"}{r.time ? ` ${r.time}` : ""}</TableCell>
                                            <TableCell>{r.actualPickupAt ? formatDateTime(r.actualPickupAt) : "—"}</TableCell>
                                            <TableCell><ImportPlace code={r.sourceHub} label={r.sourceLabel} raw={r.sourceRaw} /></TableCell>
                                            <TableCell><ImportPlace code={r.destination} label={r.destinationLabel} raw={r.destinationRaw} /></TableCell>
                                            <TableCell className="min-w-[200px]">
                                                <CustomerPartySelect aria-label={`${t("firstMile.task.customer")} ${r.line}`} value={r.billingPartyId}
                                                    onValueChange={(p) => setCustomer(r.line, p)} placeholder={r.customerCell || t("firstMile.import.customerMissing")}
                                                    size="sm" className="min-w-[200px]" />
                                            </TableCell>
                                            <TableCell>{r.jobCategory || "—"}</TableCell>
                                            <TableCell>{r.truckType || "—"}</TableCell>
                                            <TableCell className="font-mono">{r.plate || "—"}</TableCell>
                                            <TableCell className="font-mono text-xs">{(res?.ok && res.taskNo) || r.taskNo || "—"}</TableCell>
                                            <TableCell className="text-xs">
                                                {r.driverId ? <span className="font-medium text-success">{r.driverName}</span>
                                                    : r.driverName || r.driverPhone ? <span className="text-destructive">{r.driverName || r.driverPhone}</span>
                                                        : <span className="text-muted-foreground">{t("jobAssign.import.noDriver")}</span>}
                                            </TableCell>
                                            <TableCell className="max-w-[320px] whitespace-normal! text-xs">
                                                {res ? (
                                                    res.ok ? (
                                                        <span className="flex items-center gap-1 text-success"><Check className="h-3 w-3" />{t("taskBoard.import.valid")}</span>
                                                    ) : (
                                                        <span className="text-destructive">{res.text}</span>
                                                    )
                                                ) : (
                                                    <span className="text-muted-foreground">—</span>
                                                )}
                                            </TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </div>
                ) : null}
                {checked && invalid > 0 ? <p className="text-sm text-destructive">{t("taskBoard.import.invalidRows", { count: invalid })}</p> : null}
                <DialogFooter>
                    <Button variant="outline" onClick={onClose} disabled={busy !== null}>
                        {t("firstMile.import.cancel")}
                    </Button>
                    <Button variant="secondary" onClick={() => void run(true)} disabled={busy !== null || rows.length === 0}>
                        {busy === "check" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                        {t("taskBoard.import.check")}
                    </Button>
                    <Button onClick={() => void run(false)} disabled={busy !== null || rows.length === 0}>
                        {busy === "import" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                        {t("firstMile.import.upload")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
