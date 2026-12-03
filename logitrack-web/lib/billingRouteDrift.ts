import { extractHubId, normalizeDestinationCode } from "./billingCompute";

/**
 * The route a billed row was PRICED on vs. the route its task carries NOW.
 *
 * The Billing Document prints the route frozen onto the trip when it was priced
 * (`billingLookupHubId` / `billingLookupDestination`), not the task. Editing the task route after
 * delivery (Driver Monitor edit, Job Assign) used to leave that snapshot — and the price that came
 * with it — on the old route without anyone noticing. This compares the two so the page can flag it.
 *
 * The task side is not compared as stored: it is first turned into what the SERVER would freeze for
 * it today (`predictPricedRoute`), using the server's own hub maps (`buildServerHubMaps`). Resolving
 * it any other way — e.g. with the page's display maps, which differ in case, tie-break and fields —
 * flags routes that never changed.
 */

/** Hub maps exactly as the server builds them for pricing. */
export interface ServerHubMaps {
    nameToCode: Map<string, string>;
    codeToName: Map<string, string>;
}

/**
 * Mirror of `buildHubMaps` in `functions/src/tripBillingOnDelivered.ts` — keep the two in step.
 * Same fields, exact (trimmed, case-sensitive) names, a name equal to its code skipped, and the FIRST
 * hub wins a duplicate name. Pass the hubs in document-id order (what a plain collection read returns,
 * on the server too) so ties break the same way.
 */
export function buildServerHubMaps(hubs: Iterable<Record<string, unknown>>): ServerHubMaps {
    const nameToCode = new Map<string, string>();
    const codeToName = new Map<string, string>();
    for (const data of hubs) {
        const code = String(data.source_id ?? data.hubId ?? "").trim();
        if (!code) continue;
        for (const nameField of [data.source_name_th, data.source_name_en, data.hubName]) {
            const name = typeof nameField === "string" ? nameField.trim() : "";
            if (name && name !== code && !nameToCode.has(name)) nameToCode.set(name, code);
        }
        const displayName = typeof data.source_name_th === "string" ? data.source_name_th.trim() : "";
        if (displayName && !codeToName.has(code)) codeToName.set(code, displayName);
    }
    return { nameToCode, codeToName };
}

/**
 * What the server would freeze for this task if it priced it now (`tryWriteBillingSnapshotFromTripData`):
 * the origin as `billingLookupHubId`, and every destination key it may price on as
 * `billingLookupDestination` — the code form first, then the Thai display name it retries with for
 * customers whose rate cards are keyed by name.
 */
export function predictPricedRoute(
    task: { sourceHub?: unknown; destination?: unknown },
    maps: ServerHubMaps
): { origin?: string; destinations: string[] } {
    // Like the server, a non-string value (e.g. a number from a bad Excel import) is "no route".
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const toCode = (raw: string | undefined) => (raw ? maps.nameToCode.get(raw.trim()) ?? raw : undefined);

    const origin = extractHubId(toCode(str(task.sourceHub))) || undefined;

    const rawDest = str(task.destination);
    const resolvedDest = toCode(rawDest);
    const destinations: string[] = [];
    const add = (v: string | undefined) => {
        const code = normalizeDestinationCode(v);
        if (code && !destinations.includes(code)) destinations.push(code);
    };
    add(resolvedDest);
    if (rawDest && resolvedDest) {
        const alias = maps.codeToName.get(resolvedDest.trim()) ?? maps.codeToName.get(rawDest.trim());
        if (alias && alias !== resolvedDest) add(alias);
    }
    return { origin, destinations };
}

export interface BillingRouteDriftInput {
    rowType?: "trip" | "multidrop_stop" | "standby";
    /** `billingLookupHubId` as stored on the trip. */
    pricedOriginCode?: string;
    /** `billingLookupDestination` as stored on the trip. */
    pricedDestinationCode?: string;
    /** `predictPricedRoute(task).origin`. */
    taskOriginCode?: string;
    /** `predictPricedRoute(task).destinations` — the priced destination matches if it equals ANY of them. */
    taskDestinationCodes?: string[];
}

export interface BillingRouteDrift {
    origin: boolean;
    destination: boolean;
}

/**
 * Which end of the route moved since the row was priced, or `null` when nothing is known to differ.
 *
 * - A side with no value on either end is "unknown", never drift — a legacy row without a snapshot
 *   or a row with no task must not be flagged.
 * - Standby carries no priced route (flat per-event rate), so it never drifts.
 * - A multidrop stop's destination comes from the trip's delivered stops, not `task.destination`,
 *   so only its origin is comparable.
 * - Known blind spot: `normalizeDestinationCode` cuts at the first "-", so the server freezes
 *   "SPK-GW" and "SPK-BN" both as "SPK" — a move between two such codes cannot be seen here.
 */
export function billingRouteDrift(row: BillingRouteDriftInput): BillingRouteDrift | null {
    if (row.rowType === "standby") return null;

    const pricedOrigin = extractHubId(row.pricedOriginCode);
    const taskOrigin = extractHubId(row.taskOriginCode);
    const origin = pricedOrigin !== "" && taskOrigin !== "" && pricedOrigin !== taskOrigin;

    let destination = false;
    if (row.rowType !== "multidrop_stop") {
        const pricedDest = normalizeDestinationCode(row.pricedDestinationCode);
        const taskDests = (row.taskDestinationCodes ?? []).map((v) => normalizeDestinationCode(v)).filter(Boolean);
        destination = pricedDest !== "" && taskDests.length > 0 && !taskDests.includes(pricedDest);
    }

    return origin || destination ? { origin, destination } : null;
}
