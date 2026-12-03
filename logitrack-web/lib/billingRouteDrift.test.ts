import { describe, expect, it } from "vitest";
import { billingRouteDrift, buildServerHubMaps, predictPricedRoute } from "./billingRouteDrift";

describe("billingRouteDrift", () => {
    it("is null when the priced route still matches the task", () => {
        expect(
            billingRouteDrift({
                rowType: "trip",
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SPK890103",
                taskOriginCode: "SPK-GW",
                taskDestinationCodes: ["SPK890103"],
            })
        ).toBeNull();
    });

    it("flags a destination edited after pricing", () => {
        expect(
            billingRouteDrift({
                rowType: "trip",
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SPK890103",
                taskOriginCode: "SPK-GW",
                taskDestinationCodes: ["SPK890174"],
            })
        ).toEqual({ origin: false, destination: true });
    });

    it("flags an origin edited after pricing", () => {
        expect(
            billingRouteDrift({
                rowType: "trip",
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SPK890103",
                taskOriginCode: "SPK-BN",
                taskDestinationCodes: ["SPK890103"],
            })
        ).toEqual({ origin: true, destination: false });
    });

    it("flags both ends when both moved", () => {
        expect(
            billingRouteDrift({
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SPK890103",
                taskOriginCode: "SPK-BN",
                taskDestinationCodes: ["SPK890174"],
            })
        ).toEqual({ origin: true, destination: true });
    });

    it("ignores spelling differences the rate lookup also ignores", () => {
        expect(
            billingRouteDrift({
                rowType: "trip",
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SPK890103",
                taskOriginCode: "spk-gw - J&T EXPRESS บางปู",
                taskDestinationCodes: ["SPK890103-ลาดกระบัง26"],
            })
        ).toBeNull();
        // SOC variants fold onto one key.
        expect(
            billingRouteDrift({
                rowType: "trip",
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SOCE",
                taskOriginCode: "SPK-GW",
                taskDestinationCodes: ["SOCE-BANGNA"],
            })
        ).toBeNull();
    });

    it("matches the priced destination against any key the server may price on", () => {
        // Priced through the Thai-name retry ("คลัง-บางนา" → "คลัง"); the task still points at the same hub.
        expect(
            billingRouteDrift({
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "คลัง",
                taskOriginCode: "SPK-GW",
                taskDestinationCodes: ["HUB01", "คลัง"],
            })
        ).toBeNull();
    });

    it("never flags when either side is unknown or blank", () => {
        expect(
            billingRouteDrift({ rowType: "trip", taskOriginCode: "SPK-GW", taskDestinationCodes: ["SPK890103"] })
        ).toBeNull();
        expect(
            billingRouteDrift({ rowType: "trip", pricedOriginCode: "SPK-GW", pricedDestinationCode: "SPK890103" })
        ).toBeNull();
        expect(
            billingRouteDrift({
                pricedOriginCode: "   ",
                pricedDestinationCode: "SPK890103",
                taskOriginCode: "SPK-BN",
                taskDestinationCodes: ["   "],
            })
        ).toBeNull();
    });

    it("compares only the origin on a multidrop stop", () => {
        expect(
            billingRouteDrift({
                rowType: "multidrop_stop",
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "SPK890174",
                taskOriginCode: "SPK-GW",
                taskDestinationCodes: ["SPK890103"],
            })
        ).toBeNull();
        expect(
            billingRouteDrift({
                rowType: "multidrop_stop",
                pricedOriginCode: "SPK-GW",
                taskOriginCode: "SPK-BN",
            })
        ).toEqual({ origin: true, destination: false });
    });

    it("never flags standby", () => {
        expect(
            billingRouteDrift({
                rowType: "standby",
                pricedOriginCode: "SPK-GW",
                taskOriginCode: "SPK-BN",
            })
        ).toBeNull();
    });

    it("cannot see a move between two dashed codes — the server froze both as the same key", () => {
        // Locks the known blind spot (normalizeDestinationCode cuts at "-"): change this test
        // together with the server if the snapshot ever keeps the full code.
        expect(
            billingRouteDrift({
                pricedOriginCode: "SOCE",
                pricedDestinationCode: "SPK",
                taskOriginCode: "SOCE",
                taskDestinationCodes: ["SPK-BN"],
            })
        ).toBeNull();
    });
});

describe("buildServerHubMaps", () => {
    it("keeps the first hub for a duplicate name, like the server", () => {
        const maps = buildServerHubMaps([
            { source_id: "OLD01", source_name_th: "คลังบางนา" },
            { source_id: "NEW01", source_name_th: "คลังบางนา" },
        ]);
        expect(maps.nameToCode.get("คลังบางนา")).toBe("OLD01");
    });

    it("maps names exactly, skips a name equal to its code, and skips hubs without a code", () => {
        const maps = buildServerHubMaps([
            { source_id: "SPK-GW", source_name_th: "SPK-GW", source_name_en: "J&T EXPRESS บางปู" },
            { source_name_th: "ไม่มีรหัส" },
        ]);
        expect(maps.nameToCode.has("SPK-GW")).toBe(false);
        expect(maps.nameToCode.get("J&T EXPRESS บางปู")).toBe("SPK-GW");
        expect(maps.nameToCode.get("j&t express บางปู")).toBeUndefined();
        expect(maps.nameToCode.has("ไม่มีรหัส")).toBe(false);
        expect(maps.codeToName.get("SPK-GW")).toBe("SPK-GW");
    });
});

describe("predictPricedRoute", () => {
    const maps = buildServerHubMaps([
        { source_id: "SPK-GW", source_name_th: "J&T EXPRESS บางปู" },
        { source_id: "HUB01", source_name_th: "คลัง-บางนา" },
        { source_id: "SPK890174", source_name_th: "ห้วยขวาง10" },
    ]);

    it("resolves names to the codes the server prices on", () => {
        expect(predictPricedRoute({ sourceHub: "J&T EXPRESS บางปู", destination: "ห้วยขวาง10" }, maps)).toEqual({
            origin: "SPK-GW",
            destinations: ["SPK890174", "ห้วยขวาง10"],
        });
    });

    it("adds the Thai-name key the server retries with, cut the way the server cuts it", () => {
        expect(predictPricedRoute({ sourceHub: "SPK-GW", destination: "HUB01" }, maps)).toEqual({
            origin: "SPK-GW",
            destinations: ["HUB01", "คลัง"],
        });
    });

    it("leaves unknown values as they are and returns nothing for a missing route", () => {
        expect(predictPricedRoute({ sourceHub: "SOCE (บัวโรย)", destination: "SPK890103" }, maps)).toEqual({
            origin: "SOCE (บัวโรย)",
            destinations: ["SPK890103"],
        });
        expect(predictPricedRoute({}, maps)).toEqual({ origin: undefined, destinations: [] });
    });

    it("treats a non-string route value as no route instead of throwing (Gemini review round 2)", () => {
        expect(predictPricedRoute({ sourceHub: 890103, destination: { bad: true } }, maps)).toEqual({
            origin: undefined,
            destinations: [],
        });
    });

    it("does not flag a trip priced through the Thai-name retry (Gemini review F4)", () => {
        const predicted = predictPricedRoute({ sourceHub: "SPK-GW", destination: "HUB01" }, maps);
        expect(
            billingRouteDrift({
                pricedOriginCode: "SPK-GW",
                pricedDestinationCode: "คลัง",
                taskOriginCode: predicted.origin,
                taskDestinationCodes: predicted.destinations,
            })
        ).toBeNull();
    });
});
