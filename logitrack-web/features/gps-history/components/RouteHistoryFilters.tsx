"use client";

import { useCallback } from "react";
import { format } from "date-fns";
import { Satellite } from "lucide-react";
import { useLanguage } from "@/context/language";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DatePicker } from "@/components/ui/date-picker";
import { TruckSelect } from "@/components/entity-pickers";
import type { TruckPick } from "@/features/accounting/api/pickers.go";

/** A truck that carries a tracker now: its plate and the device label. */
export interface DeviceTruck {
    plate: string;
    label: string;
}

interface Props {
    /** truckId → its tracker, trucks that currently carry one (they are offered as quick picks). */
    deviceTrucks: Map<string, DeviceTruck> | null;
    truckId: string;
    /** The plate of `truckId` when known (the picker's label). */
    truckPlate: string | null;
    date: string;
    from: string;
    to: string;
    /** Today in Thai time, "YYYY-MM-DD" — latest selectable date. */
    today: string;
    onChange: (next: { truckId?: string; date?: string; from?: string; to?: string }) => void;
}

const HHMM = /^\d{2}:\d{2}$/;

export function RouteHistoryFilters({ deviceTrucks, truckId, truckPlate, date, from, to, today, onChange }: Props) {
    const { t } = useLanguage();

    // The picker searches the whole fleet on the server; a truck that carries a tracker says so.
    const describe = useCallback(
        (truck: TruckPick) => {
            const device = deviceTrucks?.get(truck.id);
            return device ? { description: `${t("gpsHistory.filters.hasDevice")} (${device.label})` } : undefined;
        },
        [deviceTrucks, t],
    );
    const tracked = deviceTrucks ? [...deviceTrucks.entries()].sort((a, b) => a[1].plate.localeCompare(b[1].plate)).slice(0, 12) : [];

    const dateValue = date ? new Date(`${date}T00:00:00`) : undefined;

    return (
        <div className="space-y-3">
            <div className="grid gap-4 md:grid-cols-[minmax(240px,2fr)_minmax(180px,1fr)_auto_auto_auto] md:items-end">
                <div className="space-y-2">
                    <Label>{t("gpsHistory.filters.truck")}</Label>
                    <TruckSelect
                        aria-label={t("gpsHistory.filters.truck")}
                        value={truckId}
                        selectedLabel={truckPlate}
                        describe={describe}
                        onValueChange={(v) => onChange({ truckId: v })}
                        placeholder={t("gpsHistory.filters.truckPlaceholder")}
                    />
                </div>
                <div className="space-y-2">
                    <Label>{t("gpsHistory.filters.date")}</Label>
                    <DatePicker
                        value={dateValue}
                        onChange={(d) => d && onChange({ date: format(d, "yyyy-MM-dd") })}
                        disabled={(d) => format(d, "yyyy-MM-dd") > today}
                        toDate={new Date(`${today}T00:00:00`)}
                        fromYear={2026}
                    />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gps-history-from">{t("gpsHistory.filters.from")}</Label>
                    <Input
                        id="gps-history-from"
                        type="time"
                        value={from}
                        onChange={(e) => HHMM.test(e.target.value) && onChange({ from: e.target.value })}
                        className="w-32"
                    />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="gps-history-to">{t("gpsHistory.filters.to")}</Label>
                    <Input
                        id="gps-history-to"
                        type="time"
                        value={to}
                        onChange={(e) => HHMM.test(e.target.value) && onChange({ to: e.target.value })}
                        className="w-32"
                    />
                </div>
                <Button
                    variant="outline"
                    onClick={() => onChange({ date: today, from: "00:00", to: "23:59" })}
                    disabled={date === today && from === "00:00" && to === "23:59"}
                >
                    {t("gpsHistory.filters.today")}
                </Button>
            </div>
            {tracked.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">{t("gpsHistory.filters.hasDevice")}:</span>
                    {tracked.map(([id, d]) => (
                        <Button key={id} size="sm" variant={id === truckId ? "default" : "outline"} onClick={() => onChange({ truckId: id })}>
                            <Satellite className="mr-1 h-3 w-3" />
                            {d.plate || d.label}
                        </Button>
                    ))}
                </div>
            )}
        </div>
    );
}
