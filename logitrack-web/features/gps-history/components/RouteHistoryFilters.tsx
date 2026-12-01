"use client";

import { useMemo } from "react";
import { format } from "date-fns";
import { useLanguage } from "@/context/language";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DatePicker } from "@/components/ui/date-picker";
import { SearchableSelect } from "@/components/ui/searchable-select";
import type { TaskTruck } from "@/features/tasks/services/taskService";

interface Props {
    trucks: TaskTruck[];
    /** truckId → device label, trucks that currently carry a tracker. */
    deviceTrucks: Map<string, string>;
    truckId: string;
    date: string;
    from: string;
    to: string;
    /** Today in Thai time, "YYYY-MM-DD" — latest selectable date. */
    today: string;
    onChange: (next: { truckId?: string; date?: string; from?: string; to?: string }) => void;
}

const HHMM = /^\d{2}:\d{2}$/;

export function RouteHistoryFilters({ trucks, deviceTrucks, truckId, date, from, to, today, onChange }: Props) {
    const { t } = useLanguage();

    // Trucks with a tracker first, then by plate.
    const options = useMemo(
        () =>
            [...trucks]
                .sort((a, b) => {
                    const ga = deviceTrucks.has(a.id) ? 0 : 1;
                    const gb = deviceTrucks.has(b.id) ? 0 : 1;
                    return ga - gb || (a.licensePlate ?? "").localeCompare(b.licensePlate ?? "");
                })
                .map((truck) => ({
                    value: truck.id,
                    label: deviceTrucks.has(truck.id)
                        ? `${truck.licensePlate || truck.id} · ${t("gpsHistory.filters.hasDevice")} (${deviceTrucks.get(truck.id)})`
                        : truck.licensePlate || truck.id,
                })),
        [trucks, deviceTrucks, t],
    );

    const dateValue = date ? new Date(`${date}T00:00:00`) : undefined;

    return (
        <div className="grid gap-4 md:grid-cols-[minmax(240px,2fr)_minmax(180px,1fr)_auto_auto_auto] md:items-end">
            <SearchableSelect
                label={t("gpsHistory.filters.truck")}
                value={truckId}
                onValueChange={(v) => onChange({ truckId: v })}
                options={options}
                placeholder={t("gpsHistory.filters.truckPlaceholder")}
            />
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
    );
}
