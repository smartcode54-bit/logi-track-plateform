"use client";

import { KeyRound, MoreHorizontal, Pencil, Power, PowerOff, Route } from "lucide-react";

import { useLanguage } from "@/context/language";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { GpsDevice } from "@/validate/gpsDeviceSchema";

/** A moving device reports every 30 s and a parked one every 5 min — 10 min of silence means trouble. */
export const GPS_DEVICE_STALE_MS = 10 * 60 * 1000;
/** Below this the modem resets under transmit peaks (matches VBAT_LOW in the firmware). */
const VBAT_LOW = 3.5;

interface Props {
    devices: GpsDevice[];
    now: number;
    onEdit: (device: GpsDevice) => void;
    onRotateKey: (device: GpsDevice) => void;
    onToggleStatus: (device: GpsDevice) => void;
    /** Open the route history page for the device's truck (only offered when bound to a truck and given). */
    onViewHistory?: (device: GpsDevice) => void;
}

function grade(v: number | null): string {
    return v === null ? "—" : `${v}/4`;
}

export function GpsDeviceTable({ devices, now, onEdit, onRotateKey, onToggleStatus, onViewHistory }: Props) {
    const { t } = useLanguage();

    return (
        <div className="overflow-x-auto">
            <Table>
                <TableHeader>
                    <TableRow>
                        <TableHead>{t("gpsDevices.table.device")}</TableHead>
                        <TableHead>{t("gpsDevices.table.truck")}</TableHead>
                        <TableHead>{t("gpsDevices.table.lastSeen")}</TableHead>
                        <TableHead>{t("gpsDevices.table.fw")}</TableHead>
                        <TableHead>{t("gpsDevices.table.power")}</TableHead>
                        <TableHead>{t("gpsDevices.table.signal")}</TableHead>
                        <TableHead>{t("gpsDevices.table.backlog")}</TableHead>
                        <TableHead>{t("gpsDevices.table.status")}</TableHead>
                        <TableHead className="w-12" />
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {devices.map((d) => {
                        const s = d.lastStatus;
                        const seenMs = d.lastSeenAt?.getTime() ?? null;
                        const stale = seenMs === null || now - seenMs > GPS_DEVICE_STALE_MS;
                        const lowPower = s?.vbat !== null && s?.vbat !== undefined && s.vbat < VBAT_LOW;
                        return (
                            <TableRow key={d.id} className={d.status === "disabled" ? "opacity-60" : undefined}>
                                <TableCell>
                                    <div className="font-medium">{d.label || "—"}</div>
                                    <div className="font-mono text-xs text-muted-foreground">{d.imei}</div>
                                </TableCell>
                                <TableCell>
                                    {d.truckId ? (
                                        <span className="font-medium">{d.truckLicensePlate || d.truckId}</span>
                                    ) : (
                                        <Badge variant="outline">{t("gpsDevices.badge.noTruck")}</Badge>
                                    )}
                                </TableCell>
                                <TableCell>
                                    <div className="text-sm">{d.lastSeenAt ? d.lastSeenAt.toLocaleString() : t("gpsDevices.badge.never")}</div>
                                    <div className="mt-1 flex flex-wrap gap-1">
                                        {stale && d.status === "active" && (
                                            <Badge variant="destructive">{t("gpsDevices.badge.stale")}</Badge>
                                        )}
                                        {s?.mode && (
                                            <Badge variant="secondary">{t(`gpsDevices.mode.${s.mode}`)}</Badge>
                                        )}
                                    </div>
                                </TableCell>
                                <TableCell className="font-mono text-xs">{d.fwVersion ?? "—"}</TableCell>
                                <TableCell className={lowPower ? "font-medium text-destructive" : undefined}>
                                    {s?.vbat !== null && s?.vbat !== undefined ? `${s.vbat.toFixed(2)} V` : "—"}
                                    {s?.vbatMin !== null && s?.vbatMin !== undefined && (
                                        <div className="text-xs text-muted-foreground">
                                            {t("gpsDevices.power.min", { value: s.vbatMin.toFixed(2) })}
                                        </div>
                                    )}
                                </TableCell>
                                <TableCell className="text-sm">
                                    <div>{t("gpsDevices.signal.gps", { grade: grade(s?.gps ?? null) })}</div>
                                    <div>{t("gpsDevices.signal.net", { grade: grade(s?.net ?? null) })}</div>
                                </TableCell>
                                <TableCell className="text-sm">
                                    {s?.backlog ?? "—"}
                                    {!!s?.droppedBatches && (
                                        <div className="text-xs text-destructive">
                                            {t("gpsDevices.backlog.dropped", { count: s.droppedBatches })}
                                        </div>
                                    )}
                                </TableCell>
                                <TableCell>
                                    <Badge variant={d.status === "active" ? "default" : "outline"}>
                                        {t(`gpsDevices.badge.${d.status}`)}
                                    </Badge>
                                </TableCell>
                                <TableCell>
                                    <DropdownMenu>
                                        <DropdownMenuTrigger asChild>
                                            <Button variant="ghost" size="icon" aria-label={t("gpsDevices.table.actions")}>
                                                <MoreHorizontal className="h-4 w-4" />
                                            </Button>
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end">
                                            {d.truckId && onViewHistory && (
                                                <DropdownMenuItem onClick={() => onViewHistory(d)}>
                                                    <Route className="mr-2 h-4 w-4" />
                                                    {t("gpsDevices.actions.viewHistory")}
                                                </DropdownMenuItem>
                                            )}
                                            <DropdownMenuItem onClick={() => onEdit(d)}>
                                                <Pencil className="mr-2 h-4 w-4" />
                                                {t("gpsDevices.actions.edit")}
                                            </DropdownMenuItem>
                                            <DropdownMenuItem onClick={() => onRotateKey(d)}>
                                                <KeyRound className="mr-2 h-4 w-4" />
                                                {t("gpsDevices.actions.rotateKey")}
                                            </DropdownMenuItem>
                                            <DropdownMenuSeparator />
                                            <DropdownMenuItem onClick={() => onToggleStatus(d)}>
                                                {d.status === "active" ? (
                                                    <PowerOff className="mr-2 h-4 w-4" />
                                                ) : (
                                                    <Power className="mr-2 h-4 w-4" />
                                                )}
                                                {d.status === "active" ? t("gpsDevices.actions.disable") : t("gpsDevices.actions.enable")}
                                            </DropdownMenuItem>
                                        </DropdownMenuContent>
                                    </DropdownMenu>
                                </TableCell>
                            </TableRow>
                        );
                    })}
                </TableBody>
            </Table>
        </div>
    );
}
