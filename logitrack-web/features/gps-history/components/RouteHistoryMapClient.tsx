"use client";

/**
 * The route history map on the shared Google map (GMAPS; main drew it with Leaflet), loaded only through
 * `RouteHistoryMap` (`next/dynamic`). It draws `lib/gpsHistory`'s cleaned path (`day.path`, the same indexes as
 * `day.points`): one line per continuous segment with direction arrows (Google's repeated symbol, so a parked,
 * collapsed stretch carries none and none crosses a gap), a dashed line per data gap, start / end / numbered stop
 * markers and the slider's marker, which is the only thing that moves while scrubbing (N2).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { AdvancedMarker, InfoWindow, useMap } from "@vis.gl/react-google-maps";

import { GoogleMap, MarkerWithPopup, THAILAND_CENTER, fitPoints } from "@/components/map/GoogleMap";
import { useLanguage } from "@/context/language";
import { bangkokTimeStr, distanceM, type RouteDay } from "@/lib/gpsHistory";
import { formatDuration } from "../utils/format";

export interface RouteHistoryMapProps {
    day: RouteDay | null;
    stopPlaces: (string | null)[];
    /** Index into day.points of the slider position. */
    cursorIndex: number;
    /** Stop to zoom to; bump `focusNonce` to re-zoom to the same stop. */
    focusStopIndex: number | null;
    focusNonce: number;
    /** User clicked the route: move the slider to the nearest point. */
    onPickIndex: (index: number) => void;
}

/**
 * A theme token as a colour Google's renderer takes: the tokens are oklch, so the browser paints one pixel with it
 * and the sRGB value is read back. Without a 2D canvas (tests) the fallback keyword is used.
 */
function themeColor(token: string, fallback: string): string {
    if (typeof document === "undefined") return fallback;
    const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    const ctx = document.createElement("canvas").getContext("2d");
    if (!value || !ctx) return fallback;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

function Dot({ token, size = 14 }: { token: string; size?: number }) {
    return (
        <div
            aria-hidden="true"
            style={{ width: size, height: size, borderRadius: "50%", background: `var(${token})`, border: "2px solid var(--card)", boxShadow: "0 1px 3px var(--border)" }}
        />
    );
}

function StopPin({ n }: { n: number }) {
    return (
        <div className="flex size-6 items-center justify-center rounded-full border-2 border-card bg-warning text-xs font-semibold text-warning-foreground shadow">
            {n}
        </div>
    );
}

function RouteLines({ day, onPickIndex }: Pick<RouteHistoryMapProps, "day" | "onPickIndex">) {
    const map = useMap();
    const { t } = useLanguage();
    const [gapNote, setGapNote] = useState<{ at: google.maps.LatLngLiteral; text: string } | null>(null);
    // Latest click handler without re-drawing the lines on every render.
    const pickRef = useRef(onPickIndex);
    useEffect(() => {
        pickRef.current = onPickIndex;
    }, [onPickIndex]);

    useEffect(() => {
        if (!map || !day || day.path.length === 0) return;
        const pts = day.path;
        const route = themeColor("--primary", "blue");
        const gapColor = themeColor("--muted-foreground", "gray");
        const lines: google.maps.Polyline[] = [];
        const pickNearest = (e: google.maps.MapMouseEvent) => {
            if (!e.latLng) return;
            const at = { lat: e.latLng.lat(), lng: e.latLng.lng() };
            let best = 0;
            let bestD = Infinity;
            for (let i = 0; i < pts.length; i++) {
                const d = distanceM(at, pts[i]);
                if (d < bestD) {
                    bestD = d;
                    best = i;
                }
            }
            pickRef.current(best);
        };
        for (const seg of day.segments) {
            const path = pts.slice(seg.startIdx, seg.endIdx + 1).map((p) => ({ lat: p.lat, lng: p.lng }));
            if (path.length < 2) continue;
            const line = new google.maps.Polyline({
                map,
                path,
                strokeColor: route,
                strokeOpacity: 0.85,
                strokeWeight: 4,
                icons: [{ icon: { path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW, scale: 2.5, strokeWeight: 1.5, fillOpacity: 1, fillColor: route, strokeColor: "white" }, repeat: "90px", offset: "45px" }],
            });
            line.addListener("click", pickNearest);
            lines.push(line);
        }
        for (const g of day.gaps) {
            const line = new google.maps.Polyline({
                map,
                path: [pts[g.fromIdx], pts[g.toIdx]].map((p) => ({ lat: p.lat, lng: p.lng })),
                strokeOpacity: 0,
                icons: [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 1, strokeColor: gapColor, scale: 2 }, offset: "0", repeat: "10px" }],
            });
            const text = t("gpsHistory.map.gapTooltip", { from: bangkokTimeStr(g.startMs).slice(0, 5), to: bangkokTimeStr(g.endMs).slice(0, 5) });
            line.addListener("click", (e: google.maps.MapMouseEvent) => e.latLng && setGapNote({ at: e.latLng.toJSON(), text }));
            lines.push(line);
        }
        fitPoints(map, pts, { padding: 24, maxZoom: 17, singleZoom: 16 });
        return () => {
            for (const l of lines) l.setMap(null);
            setGapNote(null);
        };
    }, [map, day, t]);

    return gapNote ? (
        <InfoWindow position={gapNote.at} onCloseClick={() => setGapNote(null)}>
            <p className="text-xs">{gapNote.text}</p>
        </InfoWindow>
    ) : null;
}

function FocusStop({ day, focusStopIndex, focusNonce }: Pick<RouteHistoryMapProps, "day" | "focusStopIndex" | "focusNonce">) {
    const map = useMap();
    useEffect(() => {
        const s = day && focusStopIndex !== null ? day.stops[focusStopIndex] : null;
        if (!map || !s) return;
        map.setCenter({ lat: s.lat, lng: s.lng });
        map.setZoom(17);
    }, [map, day, focusStopIndex, focusNonce]);
    return null;
}

export function RouteHistoryMapClient({ day, stopPlaces, cursorIndex, focusStopIndex, focusNonce, onPickIndex }: RouteHistoryMapProps) {
    const { t } = useLanguage();
    const [openStop, setOpenStop] = useState<number | null>(null);
    const pts = day?.path ?? [];
    const first = pts[0];
    const last = pts[pts.length - 1];
    const cursor = day && cursorIndex >= 0 && cursorIndex < pts.length ? pts[cursorIndex] : null;
    const stops = useMemo(() => day?.stops ?? [], [day]);

    return (
        <div className="h-[520px] w-full overflow-hidden rounded-lg border">
            <GoogleMap defaultCenter={THAILAND_CENTER} defaultZoom={10}>
                <RouteLines day={day} onPickIndex={onPickIndex} />
                <FocusStop day={day} focusStopIndex={focusStopIndex} focusNonce={focusNonce} />
                {first && (
                    <AdvancedMarker position={{ lat: first.lat, lng: first.lng }} title={`${t("gpsHistory.map.start")} ${bangkokTimeStr(first.t)}`}>
                        <Dot token="--success" />
                    </AdvancedMarker>
                )}
                {last && (
                    <AdvancedMarker position={{ lat: last.lat, lng: last.lng }} title={`${t("gpsHistory.map.end")} ${bangkokTimeStr(last.t)}`}>
                        <Dot token="--destructive" />
                    </AdvancedMarker>
                )}
                {stops.map((s, i) => (
                    <MarkerWithPopup
                        key={`${s.startMs}-${i}`}
                        position={{ lat: s.lat, lng: s.lng }}
                        title={`${t("gpsHistory.stops.title")} ${i + 1}`}
                        onClick={() => setOpenStop(i)}
                        onPopupClose={() => setOpenStop(null)}
                        popup={
                            openStop === i ? (
                                <div className="min-w-36 text-xs">
                                    <p className="font-semibold">
                                        {t("gpsHistory.stops.title")} {i + 1}
                                        {stopPlaces[i] ? ` · ${stopPlaces[i]}` : ""}
                                    </p>
                                    <p>
                                        {bangkokTimeStr(s.startMs).slice(0, 5)} – {bangkokTimeStr(s.endMs).slice(0, 5)}
                                    </p>
                                    <p>{formatDuration(s.durationMs, t)}</p>
                                </div>
                            ) : undefined
                        }
                    >
                        <StopPin n={i + 1} />
                    </MarkerWithPopup>
                ))}
                {cursor && (
                    <AdvancedMarker position={{ lat: cursor.lat, lng: cursor.lng }} zIndex={1000}>
                        <Dot token="--primary" size={18} />
                    </AdvancedMarker>
                )}
            </GoogleMap>
        </div>
    );
}
