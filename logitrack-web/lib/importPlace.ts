/**
 * Resolves the origin / destination typed in an import sheet to the hub `source_id` the task form
 * stores (`Hub Code`). An import that wrote the sheet text as-is ("ลาดกระบัง26", "J&T EXPRESS บางปู")
 * produced tasks the mobile loading page could not match to a hub, so the driver had to pick origin
 * and destination again, and the billing customer links (matched by code) were never stamped.
 *
 * Accepted spellings, tried in this order (the first rule with a single match wins):
 *  1. the code itself (case-insensitive)             "SPK890103", "spk-gw"
 *  2. a SOC key in one of its spellings              "SOCE (บัวโรย)" → "SOCE"
 *  3. the Thai or English name                       "ลาดกระบัง26", "J&T EXPRESS บางปู"
 *  4. "CODE - name" / "CODE-name"                    "SPK890103-ลาดกระบัง26"
 *
 * A name shared by two different codes is reported as ambiguous instead of picking one — a wrong
 * place silently mis-routes and mis-bills the trip, a rejected row only costs the admin a fix.
 */

import { SOC_KEYS, normalizeSocIdToKey } from "@/validate/taskSchema";

/** The hub fields the resolver reads — the shape `taskService.fetchHubs()` returns. */
export interface ImportPlaceHub {
    "Hub Code"?: unknown;
    "Hub Name"?: unknown;
    "Hub Name Th"?: unknown;
    station_type?: unknown;
}

export type ImportPlaceResult =
    | { kind: "resolved"; code: string }
    | { kind: "notFound" }
    | { kind: "ambiguous"; codes: string[] };

const norm = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toUpperCase();

export function resolveImportPlace(raw: unknown, hubs: ReadonlyArray<ImportPlaceHub>): ImportPlaceResult {
    const value = norm(raw);
    if (!value) return { kind: "notFound" };

    const withCode = hubs
        .map((h) => ({ code: String(h["Hub Code"] ?? "").trim(), en: norm(h["Hub Name"]), th: norm(h["Hub Name Th"]) }))
        .filter((h) => h.code);

    const pick = (matches: string[]): ImportPlaceResult | null => {
        const codes = [...new Set(matches)];
        if (codes.length === 1) return { kind: "resolved", code: codes[0] };
        if (codes.length > 1) return { kind: "ambiguous", codes };
        return null;
    };

    // 1. The code itself.
    const byCode = pick(withCode.filter((h) => norm(h.code) === value).map((h) => h.code));
    if (byCode) return byCode;

    // 2. A SOC key spelling — valid even if the hubs master has no row for that SOC.
    const soc = normalizeSocIdToKey(value);
    if ((SOC_KEYS as readonly string[]).includes(soc)) {
        return pick(withCode.filter((h) => normalizeSocIdToKey(h.code) === soc).map((h) => h.code)) ?? { kind: "resolved", code: soc };
    }

    // 3. Thai or English name.
    const byName = pick(withCode.filter((h) => h.th === value || h.en === value).map((h) => h.code));
    if (byName) return byName;

    // 4. "CODE - name" / "CODE-name": the part before the separator must be a known code.
    for (const sep of [" - ", "-", " "]) {
        const at = value.indexOf(sep);
        if (at <= 0) continue;
        const prefix = value.slice(0, at).trim();
        const byPrefix = pick(withCode.filter((h) => norm(h.code) === prefix).map((h) => h.code));
        if (byPrefix) return byPrefix;
    }

    return { kind: "notFound" };
}

export type PlaceStationType = "HUB" | "SOC";
export type ImportJobType = "FIRST_MILE" | "LINE_HAUL";

/**
 * Station type of a resolved place, read exactly as the mobile app reads it (`hubs_repository.dart`):
 * `SOC` or `RETURN_CENTER` → SOC, anything else (including blank) → HUB. A SOC key with no hubs
 * row is a SOC.
 */
export function importPlaceStationType(code: string, hubs: ReadonlyArray<ImportPlaceHub>): PlaceStationType {
    const hub = hubs.find((h) => String(h["Hub Code"] ?? "").trim() === code);
    if (!hub) return (SOC_KEYS as readonly string[]).includes(normalizeSocIdToKey(code)) ? "SOC" : "HUB";
    const type = norm(hub.station_type);
    return type === "SOC" || type === "RETURN_CENTER" ? "SOC" : "HUB";
}

/**
 * The station types a job's origin / destination must have — the rule the mobile loading page
 * enforces before it saves (FM: HUB → SOC, LH: SOC → HUB). Checking it at import means a wrong
 * place is caught by the admin, not by the driver at the pickup point.
 */
export function expectedStationTypes(jobType: ImportJobType): { source: PlaceStationType; destination: PlaceStationType } {
    return jobType === "LINE_HAUL" ? { source: "SOC", destination: "HUB" } : { source: "HUB", destination: "SOC" };
}
