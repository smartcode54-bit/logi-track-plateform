"use client";

/**
 * The first-mile, line-haul and job-assign boards over Go (T34, P2; Appendix E §E.2.1, §E.5 rows 5, 9, 11).
 *
 * One page, three routes: `['tasks',{date,type,soc,hub}]` (`GET /v1/tasks`, keyset 200 per page,
 * `keepPreviousData` while a filter changes) with the day, the destination SOC and the source hub as the server's
 * filters (W9: a busy day's SOCN tasks past row 200 are on the first page); the customer scope is RLS. The source
 * hub picker offers every hub of the Go master (TW8, the shared `HubFilterCombobox`), not the loaded rows' sources.
 * The task form, the detail and the import are mounted on open only (no hubs -> trucks -> drivers -> customers
 * waterfall on mount,
 * `useFirstMileTask.ts:66-106`); their pickers are cached queries (`['hubs',{view:'go'}]`, `['customers',
 * {fields:'minimal'}]`) and server searches (drivers, trucks). SSE `task.*` refreshes the board in every tab
 * (500 ms window), so a mobile check-in shows without a reload.
 */
import { ListPager, useListPager } from "@/components/list-pager";
import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { Ban, Calendar as CalendarIcon, ChevronDown, Copy, FileSpreadsheet, MoreHorizontal, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { useLanguage } from "@/context/language";
import { PageHeader } from "@/components/page-header";
import { useCan, useMe } from "@/features/auth/api/useMe";
import { navigationProfileOf, profileRouteLabelKey, type NavigationProfile } from "@/features/auth/utils/navigationProfile";
import { ApiErrorAlert, formatDateTime, formatDay } from "@/features/accounting/components/go/shared";
import { apiErrorText } from "@/lib/apiError";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { driverPicksQuery } from "@/features/accounting/api/pickers.go";
import { driverOption, useDebouncedValue, useServerSearch } from "@/components/entity-pickers";
import { SearchSelect, nodeText, type SearchSelectOption } from "@/components/ui/search-select";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import { HubFilterCombobox } from "@/features/hubs/components/HubFilterCombobox";
import {
    BOARD_ALL,
    boardTime,
    cancelTask,
    pageItems,
    runTaskBulk,
    TASK_NO_DRIVER,
    taskBoardQuery,
    type TaskBoardType,
    type TaskDTO,
    type TaskType,
} from "../../api/tasks.go";
import { CapabilityGate, goHubFilterOptions, StopBadges, TaskStatusBadge, useGoHubs, VehicleClassChip } from "./opsShared";
import type { TaskFormMode } from "./TaskFormDialog";

// Mounted on open only, each its own chunk (developer-spec.md §10.11): the form and its pickers, the detail with
// the trip editor, the import with xlsx.
const TaskFormDialog = dynamic(() => import("./TaskFormDialog").then((m) => m.TaskFormDialog), { ssr: false });
const TaskDetailDialog = dynamic(() => import("./TaskDetailDialog").then((m) => m.TaskDetailDialog), { ssr: false });
const TaskImportDialog = dynamic(() => import("./TaskImportDialog").then((m) => m.TaskImportDialog), { ssr: false });

const SOC_FILTERS = ["SOCE", "SOCN", "SOCW"] as const;

const JOB_COLUMNS = [
    ["date", "firstMile.table.date"],
    ["jobType", "jobAssign.table.jobType"],
    ["source", "firstMile.table.sourceHub"],
    ["destination", "firstMile.table.destination"],
    ["actualPickup", "jobAssign.table.actualPickup"],
    ["truckType", "firstMile.table.type"],
    ["taskId", "firstMile.table.shipmentId"],
    ["licensePlate", "firstMile.table.licensePlate"],
    ["driver", "firstMile.table.driver"],
    ["trip", "taskBoard.table.trip"],
    ["status", "taskBoard.table.status"],
    ["checkIn", "taskBoard.table.checkIn"],
] as const;
const DEFAULT_COLUMNS: string[] = JOB_COLUMNS.map(([key]) => key);
/**
 * The chooser remembers the columns the user HID (main 37a89173), so a column added later shows by default instead of
 * staying behind an old saved list; the old key of the visible list (`jobAssign.visibleColumns`) is ignored.
 */
const HIDDEN_COLUMNS_STORAGE_KEY = "jobAssign.hiddenColumns";

/** Job-assign's delete and bulk cancel (main a5d09bb0): only jobs the driver has not started; a cancelled one may go too. */
const canDelete = (task: TaskDTO) => task.status === "pending" || task.status === "assigned" || task.status === "cancelled";
const canBulkCancel = (task: TaskDTO) => task.status === "pending" || task.status === "assigned";

type DriverFilter = { id: string; label: string } | null;

/** The driver filter: Go's driver search, with "no driver yet" (`driverId=__none__`) first. */
function BoardDriverFilter({ value, onChange }: { value: DriverFilter; onChange: (v: DriverFilter) => void }) {
    const { t } = useLanguage();
    const make = useCallback((q: string) => driverPicksQuery(q), []);
    const search = useServerSearch(make, driverOption);
    const none: SearchSelectOption = { value: TASK_NO_DRIVER, label: t("jobAssign.filter.unassigned") };
    return (
        <SearchSelect {...search} options={[none, ...search.options]} aria-label={t("jobAssign.filter.driver")}
            value={value?.id ?? ""} selectedOption={value ? { value: value.id, label: value.label } : null}
            onValueChange={(id, o) => onChange(id && o ? { id, label: o.text ?? nodeText(o.label) } : null)}
            placeholder={t("jobAssign.filter.allDrivers")} clearable clearLabel={t("jobAssign.filter.allDrivers")} />
    );
}

type BoardKind = TaskBoardType;

const CAPABILITY: Record<BoardKind, string> = {
    first_mile: "operations:view_first_mile",
    line_haul: "operations:view_line_haul",
    all: "operations:view_first_mile",
};

export function FirstMileBoardPage() {
    return (
        <CapabilityGate capability={CAPABILITY.first_mile}>
            <Board kind="first_mile" />
        </CapabilityGate>
    );
}

export function LineHaulBoardPage() {
    return (
        <CapabilityGate capability={CAPABILITY.line_haul}>
            <Board kind="line_haul" />
        </CapabilityGate>
    );
}

export function JobAssignBoardPage() {
    return (
        <CapabilityGate capability={CAPABILITY.all} anyOf={["operations:view_line_haul"]}>
            <Board kind="all" />
        </CapabilityGate>
    );
}

/** The board's words; its title is the menu entry's label (UI3B: one name in the menu, the crumb and the H1). */
function titleKeys(kind: BoardKind, profile: NavigationProfile): { title: string; subtitle: string; add: string } {
    switch (kind) {
        case "line_haul":
            return { title: "nav.lineHaulTasks", subtitle: "lineHaul.subtitle", add: "lineHaul.newAssignment" };
        case "all":
            return { title: profileRouteLabelKey("/app/job-assign", profile) ?? "nav.jobAssign", subtitle: profile === "staff" ? "jobAssign.subtitle" : "nav.scopedTasksDescription", add: "jobAssign.addJob" };
        default:
            return { title: "nav.firstMileTasks", subtitle: "firstMile.subtitle", add: "firstMile.newAssignment" };
    }
}

interface FormState {
    mode: TaskFormMode;
    taskType: TaskType;
    task?: TaskDTO;
}

function Board({ kind }: { kind: BoardKind }) {
    const isMobile = useIsMobile();
    const { t } = useLanguage();
    const { data: profile = "staff" } = useMe(navigationProfileOf);
    const canManage = useCan("operations:manage_tasks").allowed;
    const [date, setDate] = useState<Date | undefined>(() => new Date());
    const [typeFilter, setTypeFilter] = useState<TaskBoardType>("all");
    const [soc, setSoc] = useState<string>(BOARD_ALL);
    const [hub, setHub] = useState<string>(BOARD_ALL);
    const [form, setForm] = useState<FormState | null>(null);
    const [detail, setDetail] = useState<TaskDTO | null>(null);
    const [cancelling, setCancelling] = useState<TaskDTO | null>(null);
    const [busy, setBusy] = useState(false);
    const [importOpen, setImportOpen] = useState(false);
    const [driver, setDriver] = useState<DriverFilter>(null);
    const [plateQuery, setPlateQuery] = useState("");
    const plate = useDebouncedValue(plateQuery.trim());
    const [selected, setSelected] = useState<Set<string>>(() => new Set());
    const [bulk, setBulk] = useState<{ action: "cancel" | "delete"; tasks: TaskDTO[] } | null>(null);
    const [visibleColumns, setVisibleColumns] = useState(DEFAULT_COLUMNS);
    useEffect(() => {
        if (kind !== "all") return;
        try {
            const saved: unknown = JSON.parse(localStorage.getItem(HIDDEN_COLUMNS_STORAGE_KEY) ?? "null");
            if (!Array.isArray(saved)) return;
            const columns = DEFAULT_COLUMNS.filter((key) => !saved.includes(key));
            if (columns.length) setVisibleColumns(columns);
        } catch { /* A missing or invalid browser preference uses all columns. */ }
    }, [kind]);
    const showColumn = (key: string) => kind !== "all" || visibleColumns.includes(key);
    const toggleColumn = (key: string, checked: boolean) => {
        const next = DEFAULT_COLUMNS.filter((column) => column === key ? checked : visibleColumns.includes(column));
        if (!next.length) return;
        setVisibleColumns(next);
        const hidden = DEFAULT_COLUMNS.filter((column) => !next.includes(column));
        try { localStorage.setItem(HIDDEN_COLUMNS_STORAGE_KEY, JSON.stringify(hidden)); } catch { /* Storage can be unavailable. */ }
    };

    const type: TaskBoardType = kind === "all" ? typeFilter : kind;
    // Driver and plate are Go's filters too (`driverId`, `plate`), so a busy day's later pages are filtered as well.
    const filter = { date: date ? format(date, "yyyy-MM-dd") : "", type, soc, hub, driver: driver?.id, plate: plate || undefined };
    const q = useInfiniteQuery({ ...taskBoardQuery(filter), placeholderData: keepPreviousData });
    const loaded = useMemo(() => pageItems(q.data?.pages), [q.data]);
    const { pageRows: shown, pager } = useListPager(loaded, q, filter);
    const hubs = useGoHubs();
    const hubOptions = useMemo(() => goHubFilterOptions(hubs.list), [hubs.list]);
    const keys = titleKeys(kind, profile);
    const defaultType: TaskType = type === "line_haul" ? "line_haul" : "first_mile";
    // Row selection (job-assign): only rows on screen, so a bulk action never touches a job the user cannot see.
    const selectable = kind === "all" && canManage;
    const visibleSelected = useMemo(() => shown.filter((task) => selected.has(task.id)), [shown, selected]);
    useEffect(() => {
        setSelected((prev) => {
            const next = new Set(shown.filter((task) => prev.has(task.id)).map((task) => task.id));
            return next.size === prev.size ? prev : next;
        });
    }, [shown]);
    const toggleRow = (id: string, on: boolean) =>
        setSelected((prev) => {
            const next = new Set(prev);
            if (on) next.add(id);
            else next.delete(id);
            return next;
        });
    const hasExtraFilters = soc !== BOARD_ALL || hub !== BOARD_ALL || !!driver || plateQuery.trim() !== "";
    const clearFilters = () => {
        setSoc(BOARD_ALL);
        setHub(BOARD_ALL);
        setDriver(null);
        setPlateQuery("");
    };
    const bulkEligible = bulk ? bulk.tasks.filter(bulk.action === "delete" ? canDelete : canBulkCancel) : [];
    const confirmBulk = async () => {
        if (!bulk || bulkEligible.length === 0) return;
        setBusy(true);
        try {
            const { done, failed } = await runTaskBulk(bulk.action, bulkEligible.map((task) => task.id));
            if (done > 0) toast.success(t(bulk.action === "delete" ? "jobAssign.toast.deleted" : "jobAssign.toast.cancelled", { count: done }));
            if (failed > 0) toast.error(t("jobAssign.toast.failed"));
            setSelected(new Set());
            setBulk(null);
        } finally {
            setBusy(false);
        }
    };

    const confirmCancel = async () => {
        if (!cancelling) return;
        setBusy(true);
        try {
            await cancelTask(cancelling.id, undefined);
            toast.success(t("taskBoard.cancelled"));
            setCancelling(null);
        } catch (e) {
            toast.error(apiErrorText(e, t));
        } finally {
            setBusy(false);
        }
    };

    const colSpan = kind === "all" ? visibleColumns.length + 1 + (selectable ? 1 : 0) : 12;
    return (
        <div className="flex flex-1 flex-col gap-section">
            <PageHeader
                title={t(keys.title)}
                description={t(keys.subtitle)}
                actions={
                    <>
                        <Button variant="outline" size="icon" onClick={() => void q.refetch()} aria-label={t("firstMile.sources.refresh")}>
                            <RefreshCw className={cn("h-4 w-4", q.isFetching && "animate-spin")} aria-hidden />
                        </Button>
                        {canManage ? (
                            <>
                                <Button variant="outline" className="gap-2" onClick={() => setImportOpen(true)}>
                                    <FileSpreadsheet className="h-4 w-4" aria-hidden />
                                    {t("firstMile.import.button")}
                                </Button>
                                <Button onClick={() => setForm({ mode: "create", taskType: defaultType })}>
                                    <Plus className="mr-2 h-4 w-4" aria-hidden />
                                    {t(keys.add)}
                                </Button>
                            </>
                        ) : null}
                    </>
                }
            />

            <Card>
                <CardHeader className="pb-3">
                    <CardTitle className="text-lg">{t("firstMile.filters")}</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-4">
                    <div className="flex flex-col gap-2">
                        <label className="text-sm font-medium">{t("firstMile.filter.date")}</label>
                        <div className="flex gap-2">
                            <Popover>
                                <PopoverTrigger asChild>
                                    <Button variant="outline" className={cn("w-[200px] justify-start text-left font-normal", !date && "text-muted-foreground")}>
                                        <CalendarIcon className="mr-2 h-4 w-4" />
                                        {date ? format(date, "dd/MM/yyyy") : t("firstMile.filter.pickDate")}
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent className="w-auto p-0" align="start">
                                    <Calendar mode="single" selected={date} onSelect={setDate} initialFocus />
                                </PopoverContent>
                            </Popover>
                            {date ? (
                                <Button variant="ghost" size="sm" onClick={() => setDate(undefined)} title={t("taskBoard.anyDayHint")}>
                                    {t("taskBoard.anyDay")}
                                </Button>
                            ) : null}
                        </div>
                    </div>
                    {kind === "all" ? (
                        <div className="flex min-w-[160px] flex-col gap-2">
                            <label htmlFor="task-board-type" className="text-sm font-medium">{t("jobAssign.filter.type")}</label>
                            <Select value={typeFilter} onValueChange={(v) => setTypeFilter(v as TaskBoardType)}>
                                <SelectTrigger id="task-board-type">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">{t("jobAssign.filter.allTypes")}</SelectItem>
                                    <SelectItem value="first_mile">{t("jobAssign.addFirstMile")}</SelectItem>
                                    <SelectItem value="line_haul">{t("jobAssign.addLineHaul")}</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                    ) : null}
                    <div className="flex min-w-[200px] flex-col gap-2">
                        <label className="text-sm font-medium">{t("firstMile.filter.destination")}</label>
                        <Select value={soc} onValueChange={setSoc}>
                            <SelectTrigger>
                                <SelectValue placeholder={t("firstMile.filter.allSOCs")} />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="all">{t("firstMile.filter.allSOCs")}</SelectItem>
                                {SOC_FILTERS.map((k) => (
                                    <SelectItem key={k} value={k}>
                                        {k}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="flex min-w-[220px] flex-1 flex-col gap-2">
                        <label className="text-sm font-medium">{t("firstMile.filter.sourceHub")}</label>
                        <HubFilterCombobox options={hubOptions} value={hub} onChange={setHub} allLabel={t("firstMile.filter.allHubs")} />
                    </div>
                    {kind === "all" ? (
                        <>
                            <div className="flex min-w-[200px] flex-col gap-2">
                                <span className="text-sm font-medium">{t("jobAssign.filter.driver")}</span>
                                <BoardDriverFilter value={driver} onChange={setDriver} />
                            </div>
                            <div className="flex min-w-[180px] flex-col gap-2">
                                <label htmlFor="task-board-plate" className="text-sm font-medium">{t("jobAssign.filter.plate")}</label>
                                <div className="relative">
                                    <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                                    <Input id="task-board-plate" value={plateQuery} onChange={(e) => setPlateQuery(e.target.value)}
                                        placeholder={t("jobAssign.filter.platePlaceholder")} className="pl-8" />
                                </div>
                            </div>
                            {hasExtraFilters ? (
                                <div className="flex flex-col justify-end">
                                    <Button variant="ghost" onClick={clearFilters}>
                                        <X className="mr-2 h-4 w-4" aria-hidden />
                                        {t("jobAssign.filter.clear")}
                                    </Button>
                                </div>
                            ) : null}
                        </>
                    ) : null}
                </CardContent>
            </Card>

            <ApiErrorAlert error={q.error} />

            {selectable && !isMobile && visibleSelected.length > 0 ? (
                <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/40 px-4 py-2">
                    <span className="text-sm font-medium">{t("jobAssign.bulk.selected", { count: visibleSelected.length })}</span>
                    <div className="ml-auto flex flex-wrap gap-2">
                        <Button variant="outline" size="sm" onClick={() => setBulk({ action: "cancel", tasks: visibleSelected })}>
                            <Ban className="mr-2 h-4 w-4" aria-hidden />
                            {t("jobAssign.bulk.cancel")}
                        </Button>
                        <Button variant="destructive" size="sm" onClick={() => setBulk({ action: "delete", tasks: visibleSelected })}>
                            <Trash2 className="mr-2 h-4 w-4" aria-hidden />
                            {t("jobAssign.bulk.delete")}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
                            {t("jobAssign.bulk.clear")}
                        </Button>
                    </div>
                </div>
            ) : null}

            {kind === "all" && !isMobile ? (
                <div className="flex justify-end">
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild><Button variant="outline">{t("jobAssign.columns")}</Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                            {JOB_COLUMNS.map(([key, label]) => (
                                <DropdownMenuCheckboxItem key={key} checked={visibleColumns.includes(key)}
                                    disabled={visibleColumns.length === 1 && visibleColumns.includes(key)}
                                    onSelect={(event) => event.preventDefault()} onCheckedChange={(checked) => toggleColumn(key, checked)}>
                                    {t(label)}
                                </DropdownMenuCheckboxItem>
                            ))}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            ) : null}

            {isMobile ? <div className="divide-y rounded-md border bg-card md:hidden" aria-label={t(keys.title)}>
                {q.isPending ? <p className="p-4 text-sm text-muted-foreground">{t("taskBoard.loading")}</p> : shown.length === 0 ? (
                    <p className="p-4 text-sm">{t("firstMile.table.noTasks")}</p>
                ) : shown.map((task) => (
                    <article key={task.id} className="space-y-3 p-4" aria-label={task.taskNo ?? task.source?.label ?? task.sourceHub}>
                        <div className="flex flex-wrap items-start justify-between gap-2">
                            <p className="min-w-0 break-words font-medium">{task.taskNo ?? (task.taskType === "line_haul" ? t("jobAssign.addLineHaul") : t("jobAssign.addFirstMile"))}</p>
                            <TaskStatusBadge status={task.status} />
                        </div>
                        <p className="break-words text-sm">{task.source?.label || task.sourceHub} → {task.destinationPlace?.label || task.destination}</p>
                        <p className="text-sm text-muted-foreground">{formatDay(task.planDate)} · {boardTime(task) || "—"}</p>
                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
                            <dt className="text-muted-foreground">{t("firstMile.table.driver")}</dt>
                            <dd className="break-words">{task.driverName ?? "—"}{task.helperName ? ` + ${task.helperName}` : ""}</dd>
                            <dt className="text-muted-foreground">{t("firstMile.table.licensePlate")}</dt>
                            <dd className="break-words">{task.licensePlate ?? "—"}</dd>
                        </dl>
                        <Button variant="outline" className="min-h-11 w-full" onClick={() => setDetail(task)} aria-label={`${t("common.view")} ${task.taskNo ?? task.source?.label ?? task.sourceHub}`}>
                            {t("common.view")}
                        </Button>
                    </article>
                ))}
            </div> : (
            <div className="hidden overflow-hidden rounded-md border bg-card md:block">
                <div className="overflow-x-auto">
                    <Table>
                        <TableHeader className="bg-muted/50">
                            <TableRow>
                                {selectable ? (
                                    <TableHead className="w-10">
                                        <Checkbox aria-label={t("jobAssign.selectAll")} disabled={shown.length === 0}
                                            checked={shown.length > 0 && visibleSelected.length === shown.length ? true : visibleSelected.length > 0 ? "indeterminate" : false}
                                            onCheckedChange={(v) => setSelected(v === true ? new Set(shown.map((task) => task.id)) : new Set())} />
                                    </TableHead>
                                ) : null}
                                {JOB_COLUMNS.filter(([key]) => showColumn(key) && (kind === "all" || key !== "jobType")).map(([key, label]) => (
                                    <TableHead key={key}>{t(key === "actualPickup" && kind !== "all" ? "firstMile.table.time" : label)}</TableHead>
                                ))}
                                <TableHead className="text-right">{t("firstMile.table.actions")}</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {q.isPending ? (
                                <TableRow>
                                    <TableCell colSpan={colSpan} className="h-24 text-center text-muted-foreground">
                                        {t("taskBoard.loading")}
                                    </TableCell>
                                </TableRow>
                            ) : shown.length === 0 ? (
                                <TableRow>
                                    <TableCell colSpan={colSpan} className="h-24 text-center">
                                        {t("firstMile.table.noTasks")}
                                    </TableCell>
                                </TableRow>
                            ) : (
                                shown.map((task) => (
                                    <TableRow key={task.id} className="cursor-pointer hover:bg-muted/50" onClick={() => setDetail(task)}
                                        data-state={selected.has(task.id) ? "selected" : undefined}>
                                        {selectable ? (
                                            <TableCell className="w-10" onClick={(e) => e.stopPropagation()}>
                                                <Checkbox aria-label={`${t("jobAssign.selectRow")} ${task.taskNo ?? ""}`.trim()} checked={selected.has(task.id)}
                                                    onCheckedChange={(v) => toggleRow(task.id, v === true)} />
                                            </TableCell>
                                        ) : null}
                                        {showColumn("date") ? <TableCell>{formatDay(task.planDate)}</TableCell> : null}
                                        {kind === "all" && showColumn("jobType") ? (
                                            <TableCell>
                                                <Badge variant="secondary">{task.taskType === "line_haul" ? t("jobAssign.addLineHaul") : t("jobAssign.addFirstMile")}</Badge>
                                            </TableCell>
                                        ) : null}
                                        {showColumn("source") ? <TableCell className="max-w-[220px]">
                                            <span className="block font-medium leading-tight">{task.source?.label || task.sourceHub}</span>
                                        </TableCell> : null}
                                        {showColumn("destination") ? <TableCell>
                                            {task.isMultiDelivery && task.stops.length > 1 ? (
                                                // The Driver Monitor's chip: "N stops", opened in place without opening the detail.
                                                <Collapsible>
                                                    <CollapsibleTrigger onClick={(e) => e.stopPropagation()}
                                                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-1 text-xs font-medium text-foreground hover:bg-accent">
                                                        {t("taskBoard.stops", { count: task.stops.length })}
                                                        <ChevronDown className="h-3 w-3" />
                                                    </CollapsibleTrigger>
                                                    <CollapsibleContent className="mt-2 w-max space-y-1" onClick={(e) => e.stopPropagation()}>
                                                        <StopBadges stops={task.stops} />
                                                    </CollapsibleContent>
                                                </Collapsible>
                                            ) : (task.destinationPlace?.label || task.destination)}
                                        </TableCell> : null}
                                        {showColumn("actualPickup") ? <TableCell>{kind === "all" ? formatDay(task.actualPickupAt) : boardTime(task) || "—"}</TableCell> : null}
                                        {showColumn("truckType") ? <TableCell>
                                            <VehicleClassChip value={task.truckType} />
                                        </TableCell> : null}
                                        {showColumn("taskId") ? <TableCell className="font-mono text-sm"><Button variant="link" className="h-auto px-0 max-md:min-h-11" onClick={(event) => { event.stopPropagation(); setDetail(task); }} aria-label={`${t("common.view")} ${task.taskNo ?? task.source?.label ?? task.sourceHub}`}>
                                            {task.taskNo ?? t("common.view")}
                                        </Button></TableCell> : null}
                                        {showColumn("licensePlate") ? <TableCell className="font-mono">{task.licensePlate ?? "—"}</TableCell> : null}
                                        {showColumn("driver") ? <TableCell>
                                            {task.driverName ?? "—"}
                                            {task.helperName ? <span className="block text-xs text-muted-foreground">+ {task.helperName}</span> : null}
                                        </TableCell> : null}
                                        {showColumn("trip") ? <TableCell className="font-mono text-xs">{task.trip ? task.trip.tripNo : "—"}</TableCell> : null}
                                        {showColumn("status") ? <TableCell>
                                            <TaskStatusBadge status={task.status} />
                                        </TableCell> : null}
                                        {showColumn("checkIn") ? <TableCell className="text-sm">
                                            {task.checkInAt ? (
                                                <span className="flex flex-col gap-0.5">
                                                    <span>{formatDateTime(task.checkInAt)}</span>
                                                    {task.checkInLat != null && task.checkInLng != null ? (
                                                        <a href={`https://www.google.com/maps/search/?api=1&query=${task.checkInLat},${task.checkInLng}`}
                                                            target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                                                            className="text-xs text-muted-foreground hover:underline">
                                                            {task.checkInLat.toFixed(4)}, {task.checkInLng.toFixed(4)}
                                                        </a>
                                                    ) : null}
                                                </span>
                                            ) : (
                                                <span className="text-muted-foreground">—</span>
                                            )}
                                        </TableCell> : null}
                                        <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                                            {canManage ? (
                                                <DropdownMenu>
                                                    <DropdownMenuTrigger asChild>
                                                        <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={t("firstMile.table.actions")}>
                                                            <MoreHorizontal className="h-4 w-4" />
                                                        </Button>
                                                    </DropdownMenuTrigger>
                                                    <DropdownMenuContent align="end">
                                                        <DropdownMenuItem onClick={() => setForm({ mode: "edit", taskType: task.taskType, task })}>
                                                            {task.status === "cancelled" ? t("taskBoard.reassign") : t("firstMile.table.edit")}
                                                        </DropdownMenuItem>
                                                        <DropdownMenuItem onClick={() => setForm({ mode: "duplicate", taskType: task.taskType, task })}>
                                                            <Copy className="mr-2 h-4 w-4" />
                                                            {t("jobAssign.duplicate")}
                                                        </DropdownMenuItem>
                                                        {task.status !== "cancelled" && task.status !== "completed" ? (
                                                            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => setCancelling(task)}>
                                                                {t("taskBoard.cancel")}
                                                            </DropdownMenuItem>
                                                        ) : null}
                                                        {kind === "all" ? (
                                                            <>
                                                                <DropdownMenuSeparator />
                                                                <DropdownMenuItem className="text-destructive focus:text-destructive" disabled={!canDelete(task)}
                                                                    title={canDelete(task) ? undefined : t("jobAssign.deleteNotAllowed")}
                                                                    onClick={() => setBulk({ action: "delete", tasks: [task] })}>
                                                                    <Trash2 className="mr-2 h-4 w-4" aria-hidden />
                                                                    {t("jobAssign.delete")}
                                                                </DropdownMenuItem>
                                                            </>
                                                        ) : null}
                                                    </DropdownMenuContent>
                                                </DropdownMenu>
                                            ) : null}
                                        </TableCell>
                                    </TableRow>
                                ))
                            )}
                        </TableBody>
                    </Table>
                </div>
            </div>)}
                <ListPager {...pager} className="border-t px-4 py-3" />

            {form ? (
                <TaskFormDialog
                    mode={form.mode}
                    taskType={form.taskType}
                    task={form.task}
                    allowTypeSwitch={kind === "all" && form.mode !== "edit"}
                    onClose={() => setForm(null)}
                />
            ) : null}
            {detail ? (
                <TaskDetailDialog
                    task={detail}
                    canManage={canManage}
                    onClose={() => setDetail(null)}
                    onEdit={(task) => {
                        setDetail(null);
                        setForm({ mode: "edit", taskType: task.taskType, task });
                    }}
                />
            ) : null}
            {importOpen ? <TaskImportDialog kind={kind} onClose={() => setImportOpen(false)} /> : null}

            {/* Delete (one from the row menu, or the selection) and bulk cancel: the jobs not started only, the rest counted. */}
            <Dialog open={!!bulk} onOpenChange={(o) => !o && !busy && setBulk(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{t(bulk?.action === "delete" ? "jobAssign.deleteTitle" : "jobAssign.cancelTitle")}</DialogTitle>
                        <DialogDescription>
                            {bulkEligible.length > 0
                                ? t(bulk?.action === "delete" ? "jobAssign.deleteMessage" : "jobAssign.cancelMessage", { count: bulkEligible.length })
                                : t("jobAssign.nothingEligible")}
                        </DialogDescription>
                    </DialogHeader>
                    {bulk && bulkEligible.length > 0 && bulk.tasks.length > bulkEligible.length ? (
                        <p className="text-sm text-warning">
                            {t(bulk.action === "delete" ? "jobAssign.skippedStarted" : "jobAssign.skippedNotCancellable", { count: bulk.tasks.length - bulkEligible.length })}
                        </p>
                    ) : null}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setBulk(null)} disabled={busy}>
                            {t("taskBoard.cancelAbort")}
                        </Button>
                        <Button variant="destructive" onClick={() => void confirmBulk()} disabled={busy || bulkEligible.length === 0}>
                            {bulk?.action === "delete" ? <Trash2 className="mr-2 h-4 w-4" aria-hidden /> : null}
                            {t(bulk?.action === "delete" ? "jobAssign.deleteConfirm" : "taskBoard.cancelConfirm")}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={!!cancelling} onOpenChange={(o) => !o && !busy && setCancelling(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{t("taskBoard.cancelTitle")}</DialogTitle>
                        <DialogDescription>
                            {t("taskBoard.cancelMessage", { taskNo: cancelling?.taskNo ?? cancelling?.id ?? "" })}
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setCancelling(null)} disabled={busy}>
                            {t("taskBoard.cancelAbort")}
                        </Button>
                        <Button variant="destructive" onClick={() => void confirmCancel()} disabled={busy}>
                            {t("taskBoard.cancelConfirm")}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
