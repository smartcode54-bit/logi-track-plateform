"use client";

import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { useLanguage } from "@/context/language";
import { bangkokTimeStr, distanceM, type RouteDay } from "@/lib/gpsHistory";
import { formatDuration } from "../utils/format";

const DEFAULT_CENTER: L.LatLngExpression = [13.7563, 100.5018];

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
        mapRef.current = map;
        const id = window.setTimeout(() => map.invalidateSize(), 0);
        return () => {
            window.clearTimeout(id);
            map.remove();
            mapRef.current = null;
            routeLayerRef.current = null;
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
        if (!day || day.points.length === 0) return;

        const pts = day.points;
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
    }, [day, stopPlaces, t]);

    // Slider marker
    useEffect(() => {
        const map = mapRef.current;
        const layer = routeLayerRef.current;
        if (!map || !layer || !day || cursorIndex < 0 || cursorIndex >= day.points.length) return;
        const p = day.points[cursorIndex];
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
