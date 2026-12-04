"use client";

import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { useLanguage } from "@/context/language";
import { bangkokTimeStr, distanceM, GPS_HISTORY, type RouteDay } from "@/lib/gpsHistory";
import { placeArrows } from "../utils/arrows";
import { formatDuration } from "../utils/format";

const DEFAULT_CENTER: L.LatLngExpression = [13.7563, 100.5018];

// Direction-of-travel chevron, pointing up (north) before rotation. Icons cached per 5° step.
const arrowIcons = new Map<number, L.DivIcon>();
function arrowIcon(angleDeg: number): L.DivIcon {
    const step = (Math.round(angleDeg / 5) * 5) % 360;
    let icon = arrowIcons.get(step);
    if (!icon) {
        icon = L.divIcon({
            className: "",
            html:
                `<div style="width:16px;height:16px;transform:rotate(${step}deg)">` +
                `<svg width="16" height="16" viewBox="0 0 16 16"><path d="M8 2 L14 13 L8 10 L2 13 Z" ` +
                `fill="#1e3a8a" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg></div>`,
            iconSize: [16, 16],
            iconAnchor: [8, 8],
        });
        arrowIcons.set(step, icon);
    }
    return icon;
}

/** Re-place arrows for the current zoom/view (screen-spaced; see utils/arrows.ts). */
function drawArrows(map: L.Map, layer: L.LayerGroup | null, day: RouteDay | null) {
    if (!layer) return;
    layer.clearLayers();
    if (!day || day.path.length < 2) return;
    const pts = day.path; // drawn positions (parked wobble collapsed), same indexes as day.points
    const view = map.getBounds().pad(0.2);
    const projected = pts.map((p) => map.latLngToLayerPoint([p.lat, p.lng]));
    const still = pts.map((p) => p.spd < GPS_HISTORY.stillSpeedKmh);
    const visible = pts.map((p) => view.contains([p.lat, p.lng]));
    for (const a of placeArrows(projected, day.segments, still, visible)) {
        const p = pts[a.index];
        L.marker([p.lat, p.lng], { icon: arrowIcon(a.angleDeg), interactive: false, keyboard: false, zIndexOffset: -1000 }).addTo(layer);
    }
}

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

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function stopIcon(n: number) {
    return L.divIcon({
        className: "",
        html: `<div style="width:22px;height:22px;border-radius:50%;background:#f59e0b;color:#fff;border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;font:600 11px system-ui">${n}</div>`,
        iconSize: [22, 22],
        iconAnchor: [11, 11],
    });
}

export function RouteHistoryMapClient({
    day,
    stopPlaces,
    cursorIndex,
    focusStopIndex,
    focusNonce,
    onPickIndex,
}: RouteHistoryMapProps) {
    const { t } = useLanguage();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const mapRef = useRef<L.Map | null>(null);
    const routeLayerRef = useRef<L.LayerGroup | null>(null);
    const arrowLayerRef = useRef<L.LayerGroup | null>(null);
    const dayRef = useRef<RouteDay | null>(null);
    const cursorRef = useRef<L.CircleMarker | null>(null);
    // Latest click handler without re-binding the route layers on every render.
    const pickRef = useRef(onPickIndex);
    useEffect(() => {
        pickRef.current = onPickIndex;
    }, [onPickIndex]);

    // Map once
    useEffect(() => {
        if (!containerRef.current || mapRef.current) return;
        const map = L.map(containerRef.current, { preferCanvas: true }).setView(DEFAULT_CENTER, 10);
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        }).addTo(map);
        routeLayerRef.current = L.layerGroup().addTo(map);
        arrowLayerRef.current = L.layerGroup().addTo(map);
        mapRef.current = map;
        // Arrows are spaced in screen pixels — re-place them whenever zoom or view changes.
        map.on("moveend", () => drawArrows(map, arrowLayerRef.current, dayRef.current));
        const id = window.setTimeout(() => map.invalidateSize(), 0);
        return () => {
            window.clearTimeout(id);
            map.remove();
            mapRef.current = null;
            routeLayerRef.current = null;
            arrowLayerRef.current = null;
            cursorRef.current = null;
        };
    }, []);

    // Route, gaps, start/end, stops
    useEffect(() => {
        const map = mapRef.current;
        const layer = routeLayerRef.current;
        if (!map || !layer) return;
        layer.clearLayers();
        cursorRef.current = null;
        dayRef.current = day;
        if (!day || day.path.length === 0) {
            drawArrows(map, arrowLayerRef.current, null);
            return;
        }

        // Draw the cleaned path (lib/gpsHistory buildDrawPath), not the raw fixes — indexes match day.points.
        const pts = day.path;
        const pickNearest = (e: L.LeafletMouseEvent) => {
            let best = 0;
            let bestD = Infinity;
            const at = { lat: e.latlng.lat, lng: e.latlng.lng };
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
            const latlngs: L.LatLngExpression[] = [];
            for (let i = seg.startIdx; i <= seg.endIdx; i++) latlngs.push([pts[i].lat, pts[i].lng]);
            if (latlngs.length > 1) {
                L.polyline(latlngs, { color: "#2563eb", weight: 4, opacity: 0.85 }).on("click", pickNearest).addTo(layer);
            }
        }
        for (const g of day.gaps) {
            L.polyline(
                [
                    [pts[g.fromIdx].lat, pts[g.fromIdx].lng],
                    [pts[g.toIdx].lat, pts[g.toIdx].lng],
                ],
                { color: "#9ca3af", weight: 2, dashArray: "6 8" },
            )
                .bindTooltip(
                    t("gpsHistory.map.gapTooltip", {
                        from: bangkokTimeStr(g.startMs).slice(0, 5),
                        to: bangkokTimeStr(g.endMs).slice(0, 5),
                    }),
                )
                .addTo(layer);
        }

        const first = pts[0];
        const last = pts[pts.length - 1];
        L.circleMarker([first.lat, first.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#16a34a", fillOpacity: 1 })
            .bindTooltip(`${t("gpsHistory.map.start")} ${bangkokTimeStr(first.t)}`)
            .addTo(layer);
        L.circleMarker([last.lat, last.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#dc2626", fillOpacity: 1 })
            .bindTooltip(`${t("gpsHistory.map.end")} ${bangkokTimeStr(last.t)}`)
            .addTo(layer);

        day.stops.forEach((s, i) => {
            const place = stopPlaces[i];
            const html =
                `<div style="font-size:12px;min-width:150px">` +
                `<p style="font-weight:600;margin:0 0 2px">${escapeHtml(t("gpsHistory.stops.title"))} ${i + 1}${place ? ` · ${escapeHtml(place)}` : ""}</p>` +
                `<p style="margin:0">${bangkokTimeStr(s.startMs).slice(0, 5)} – ${bangkokTimeStr(s.endMs).slice(0, 5)}</p>` +
                `<p style="margin:0">${escapeHtml(formatDuration(s.durationMs, t))}</p></div>`;
            L.marker([s.lat, s.lng], { icon: stopIcon(i + 1) }).bindPopup(html).addTo(layer);
        });

        map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lng] as [number, number])), { padding: [24, 24] });
        // moveend re-places arrows after fitBounds; draw once now too in case the view did not change.
        drawArrows(map, arrowLayerRef.current, day);
    }, [day, stopPlaces, t]);

    // Slider marker
    useEffect(() => {
        const map = mapRef.current;
        const layer = routeLayerRef.current;
        if (!map || !layer || !day || cursorIndex < 0 || cursorIndex >= day.path.length) return;
        const p = day.path[cursorIndex]; // sit on the drawn line
        if (!cursorRef.current) {
            cursorRef.current = L.circleMarker([p.lat, p.lng], {
                radius: 9,
                color: "#fff",
                weight: 3,
                fillColor: "#7c3aed",
                fillOpacity: 1,
            }).addTo(layer);
        } else {
            cursorRef.current.setLatLng([p.lat, p.lng]);
        }
        cursorRef.current.bringToFront();
    }, [day, cursorIndex]);

    // Zoom to a stop
    useEffect(() => {
        const map = mapRef.current;
        if (!map || !day || focusStopIndex === null) return;
        const s = day.stops[focusStopIndex];
        if (s) map.setView([s.lat, s.lng], 17);
    }, [day, focusStopIndex, focusNonce]);

    return <div ref={containerRef} className="h-[520px] w-full rounded-lg border z-0" />;
}
