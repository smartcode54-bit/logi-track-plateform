"use client";

import { ExternalLink } from "lucide-react";
import { useLanguage } from "@/context/language";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { bangkokTimeStr, type Stop } from "@/lib/gpsHistory";
import { formatDuration, googleMapsUrl } from "../utils/format";

interface Props {
    stops: Stop[];
    stopPlaces: (string | null)[];
    selectedIndex: number | null;
    onSelect: (index: number) => void;
}

export function StopsTable({ stops, stopPlaces, selectedIndex, onSelect }: Props) {
    const { t } = useLanguage();
    if (stops.length === 0) {
        return <p className="py-4 text-sm text-muted-foreground">{t("gpsHistory.stops.empty")}</p>;
    }
    return (
        <div className="overflow-x-auto">
            <Table>
                <TableHeader>
                    <TableRow>
                        <TableHead className="w-12">#</TableHead>
                        <TableHead>{t("gpsHistory.stops.start")}</TableHead>
                        <TableHead>{t("gpsHistory.stops.end")}</TableHead>
                        <TableHead>{t("gpsHistory.stops.duration")}</TableHead>
                        <TableHead>{t("gpsHistory.stops.place")}</TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {stops.map((s, i) => (
                        <TableRow
                            key={s.startMs}
                            className={`cursor-pointer ${selectedIndex === i ? "bg-muted" : ""}`}
                            onClick={() => onSelect(i)}
                        >
                            <TableCell className="font-medium">{i + 1}</TableCell>
                            <TableCell className="tabular-nums">{bangkokTimeStr(s.startMs).slice(0, 5)}</TableCell>
                            <TableCell className="tabular-nums">{bangkokTimeStr(s.endMs).slice(0, 5)}</TableCell>
                            <TableCell>{formatDuration(s.durationMs, t)}</TableCell>
                            <TableCell>
                                {stopPlaces[i] ?? (
                                    <a
                                        href={googleMapsUrl(s.lat, s.lng)}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 text-primary hover:underline"
                                        onClick={(e) => e.stopPropagation()}
                                    >
                                        {s.lat.toFixed(5)}, {s.lng.toFixed(5)}
                                        <ExternalLink className="h-3 w-3" />
                                    </a>
                                )}
                            </TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );
}
