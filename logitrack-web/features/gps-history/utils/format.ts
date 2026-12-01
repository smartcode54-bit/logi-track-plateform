type Translate = (key: string, params?: Record<string, string | number>) => string;

/** 75 min → "1 h 15 min" / "1 ชม. 15 นาที"; under an hour → minutes only. */
export function formatDuration(ms: number, t: Translate): string {
    const totalMin = Math.round(ms / 60_000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return h > 0 ? t("gpsHistory.duration.hm", { h, m }) : t("gpsHistory.duration.m", { m });
}

export function googleMapsUrl(lat: number, lng: number): string {
    return `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
}
