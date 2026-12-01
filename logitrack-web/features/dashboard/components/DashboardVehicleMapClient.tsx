"use client";

import { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { collection, getDocs, limit, query, Timestamp } from "firebase/firestore";
import { db } from "@/firebase/client";
import { COLLECTIONS } from "@/lib/collections";
import { useLanguage } from "@/context/language";

interface VehiclePoint {
  id: string;
  truckId: string;
  licensePlate: string;
  lat: number;
  lng: number;
  speed: number;
  engineOn: boolean;
  updatedAt: Timestamp | Date | null;
  hasIncident?: boolean;
  odometerKm?: number | null;
  fuelLevel?: number | null;
  fuelPercentage?: number | null;
  /** "logitrack_gps" = our own tracker (ADR 0032); anything else / missing = Cartrack. */
  source: "logitrack_gps" | "cartrack";
}

const DEFAULT_CENTER: L.LatLngExpression = [13.7563, 100.5018];
const DEFAULT_ZOOM = 6;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function createTruckIcon(licensePlate: string, engineOn: boolean, hasIncident?: boolean) {
  const plate = licensePlate || "—";
  const borderColor = hasIncident ? "#ef4444" : (engineOn ? "#22c55e" : "#94a3b8");
  const dotBg = engineOn ? "#22c55e" : "#94a3b8";

  const iconSrc = hasIncident ? "/exclamation_8848378.png" : "/truck_2555001.png";

  return L.divIcon({
    className: "dashboard-vehicle-marker",
    html: `
      <div style="display:flex;flex-direction:column;align-items:center;">
        <div style="background:#ffffff;border-radius:50%;width:32px;height:32px;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 4px rgba(0,0,0,0.2);border:2px solid ${borderColor};overflow:hidden;">
          <img src="${iconSrc}" alt="icon" style="width:20px;height:20px;object-fit:contain;" />
        </div>
        <span style="margin-top:2px;padding:2px 6px;border-radius:4px;font-size:10px;font-weight:600;background:#f8fafc;color:#0f172a;border:1px solid #e2e8f0;box-shadow:0 1px 2px rgba(0,0,0,0.05);white-space:nowrap;">
          <span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${dotBg};margin-right:3px;"></span>${escapeHtml(plate)}
        </span>
      </div>
    `,
    iconSize: [48, 40],
    iconAnchor: [24, 40],
  });
}

export function DashboardVehicleMapClient() {
  const { t } = useLanguage();
  const [vehicles, setVehicles] = useState<VehiclePoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const markersRef = useRef<L.Marker[]>([]);

  // Fetch data
  useEffect(() => {
    let cancelled = false;
    async function fetchData() {
      setLoading(true);
      setError(null);
      try {
        const [locSnap, incidentsSnap] = await Promise.all([
          getDocs(query(collection(db, COLLECTIONS.VEHICLE_LOCATIONS), limit(100))),
          getDocs(query(collection(db, COLLECTIONS.INCIDENT_REPORTS), limit(2000))) // Same as DashboardStats
        ]);
        if (cancelled) return;

        const incidentTruckIds = new Set<string>();
        const incidentPlates = new Set<string>();
        incidentsSnap.forEach((doc) => {
          const d = doc.data();
          if (d.truckId) incidentTruckIds.add(String(d.truckId));
          if (d.truckPlate) incidentPlates.add(String(d.truckPlate));
        });

        const list: VehiclePoint[] = [];
        locSnap.docs.forEach((doc) => {
          const d = doc.data();
          const latRaw = d.lat ?? d.latitude;
          const lngRaw = d.lng ?? d.longitude;
          const lat = typeof latRaw === "number" ? latRaw : Number(latRaw);
          const lng = typeof lngRaw === "number" ? lngRaw : Number(lngRaw);
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            const tId = d.truckId ?? "";
            const plate = d.licensePlate ?? "—";
            list.push({
              id: doc.id,
              truckId: tId,
              licensePlate: plate,
              lat,
              lng,
              speed: d.speed ?? 0,
              engineOn: d.engineOn ?? false,
              updatedAt: d.updatedAt,
              hasIncident: incidentTruckIds.has(tId) || incidentPlates.has(plate),
              odometerKm: d.odometerKm ?? null,
              fuelLevel: d.fuelLevel ?? null,
              fuelPercentage: d.fuelPercentage ?? null,
              source: d.source === "logitrack_gps" ? "logitrack_gps" : "cartrack",
            });
          }
        });
        setVehicles(list);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to fetch");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    fetchData();
    return () => { cancelled = true; };
  }, []);

  // Create map only after the container mounts (after loading/error gate). useLayoutEffect runs
  // after DOM commit so the ref is set before the markers effect runs.
  useLayoutEffect(() => {
    if (loading || error || !mapContainerRef.current || mapInstanceRef.current) return;

    const map = L.map(mapContainerRef.current, {
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      scrollWheelZoom: true,
      dragging: true,
    });

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);

    mapInstanceRef.current = map;

    const t0 = window.setTimeout(() => map.invalidateSize(), 0);
    const t1 = window.setTimeout(() => map.invalidateSize(), 200);

    return () => {
      window.clearTimeout(t0);
      window.clearTimeout(t1);
      map.remove();
      mapInstanceRef.current = null;
    };
  }, [loading, error]);

  const fitMapToVehicles = useCallback(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    map.invalidateSize();
    if (vehicles.length === 0) {
      map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
      return;
    }
    const run = () => {
      map.invalidateSize();
      if (vehicles.length === 1) {
        map.setView([vehicles[0].lat, vehicles[0].lng], 14);
      } else {
        const bounds = L.latLngBounds(vehicles.map((v) => [v.lat, v.lng] as [number, number]));
        map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(run));
  }, [vehicles]);

  // Update markers and auto-zoom whenever vehicles change (map may have just been created).
  useEffect(() => {
    if (loading || error) return;
    const map = mapInstanceRef.current;
    if (!map) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    const engineOnLabel = t("dashboard.vehicleMap.engineOn", "Engine ON");
    const engineOffLabel = t("dashboard.vehicleMap.engineOff", "Engine OFF");
    const speedLabel = t("dashboard.vehicleMap.speed", "Speed");
    const movingLabel = t("dashboard.vehicleMap.moving");
    const parkedLabel = t("dashboard.vehicleMap.parked");
    const sourceLabel = {
      logitrack_gps: t("dashboard.vehicleMap.source.logitrackGps"),
      cartrack: t("dashboard.vehicleMap.source.cartrack"),
    };

    vehicles.forEach((v) => {
      const marker = L.marker([v.lat, v.lng], {
        icon: createTruckIcon(v.licensePlate, v.engineOn, v.hasIncident),
      }).addTo(map);

      marker.bindPopup(`
        <div style="font-size:13px;min-width:140px;">
          <p style="font-weight:600;margin:0 0 4px;">${escapeHtml(v.licensePlate)} ${v.hasIncident ? '⚠️' : ''}</p>
          <p style="margin:0 0 2px;color:#6b7280;">
            ${v.source === "logitrack_gps"
              ? (v.engineOn ? `🟢 ${movingLabel}` : `⚪ ${parkedLabel}`)
              : (v.engineOn ? `🟢 ${engineOnLabel}` : `⚪ ${engineOffLabel}`)}
          </p>
          <p style="margin:0;font-size:11px;">${speedLabel}: ${v.speed} km/h</p>
          ${v.odometerKm !== null && v.odometerKm !== undefined ? `<p style="margin:2px 0 0;font-size:11px;">Odometer: ${Number(v.odometerKm).toLocaleString(undefined, {maximumFractionDigits:1})} km</p>` : ''}
          ${v.fuelLevel !== null && v.fuelLevel !== undefined ? `<p style="margin:2px 0 0;font-size:11px;">Fuel: ${v.fuelLevel} L (${v.fuelPercentage}%)</p>` : ''}
          ${v.hasIncident ? `<p style="margin:4px 0 0;font-size:11px;color:#ef4444;font-weight:600;">Incident Reported</p>` : ''}
          <p style="margin:4px 0 0;font-size:10px;color:#9ca3af;">${escapeHtml(sourceLabel[v.source])}</p>
        </div>
      `);

      markersRef.current.push(marker);
    });

    fitMapToVehicles();

    return () => {
      markersRef.current.forEach((m) => {
        try {
          m.remove();
        } catch {
          /* map layer may already be torn down */
        }
      });
      markersRef.current = [];
    };
  }, [vehicles, t, loading, error, fitMapToVehicles]);

  const fitAllVehicles = useCallback(() => {
    fitMapToVehicles();
  }, [fitMapToVehicles]);

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="px-3 py-2 border-b border-border flex items-center justify-between">
        <h3 className="text-sm font-semibold text-foreground">
          {t("dashboard.vehicleMap.title", "ตำแหน่งรถบนแผนที่")}
        </h3>
        {!loading && !error && vehicles.length > 0 && (
          <button
            type="button"
            onClick={fitAllVehicles}
            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:text-primary/80 transition-colors px-2 py-1 rounded hover:bg-muted"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            {t("dashboard.vehicleMap.centerAll", "Center")}
          </button>
        )}
      </div>
      <div className="relative h-[500px] min-h-[400px] w-full bg-muted/30">
        {loading && (
          <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-background/60">
            <p className="text-sm text-muted-foreground">{t("dashboard.vehicleMap.loading", "Loading...")}</p>
          </div>
        )}
        {error && !loading && (
          <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-background/80">
            <p className="text-sm text-muted-foreground">{t("dashboard.vehiclePosition.loadError", "Unable to load vehicle positions.")}</p>
          </div>
        )}
        {!error && !loading && (
          <div
            ref={mapContainerRef}
            style={{ height: "100%", width: "100%" }}
            className="relative h-full w-full overflow-hidden z-0"
          />
        )}
      </div>
    </div>
  );
}
