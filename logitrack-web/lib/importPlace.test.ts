import { describe, expect, it } from "vitest";
import { resolveImportPlace, type ImportPlaceHub } from "./importPlace";

const hubs: ImportPlaceHub[] = [
    { "Hub Code": "SPK-GW", "Hub Name": "J&T EXPRESS Bang Pu", "Hub Name Th": "J&T EXPRESS บางปู" },
    { "Hub Code": "SPK890103", "Hub Name": "Lat Krabang 26", "Hub Name Th": "ลาดกระบัง26" },
    { "Hub Code": "SPK890174", "Hub Name": "", "Hub Name Th": "ห้วยขวาง10" },
    { "Hub Code": "SOCE", "Hub Name": "SOCE (Bueroi)", "Hub Name Th": "SOCE (บัวโรย)" },
    { "Hub Code": "DUP-1", "Hub Name": "Same Name", "Hub Name Th": "" },
    { "Hub Code": "DUP-2", "Hub Name": "Same Name", "Hub Name Th": "" },
];

describe("resolveImportPlace", () => {
    it("passes a code through, case-insensitively", () => {
        expect(resolveImportPlace("SPK890103", hubs)).toEqual({ kind: "resolved", code: "SPK890103" });
        expect(resolveImportPlace(" spk-gw ", hubs)).toEqual({ kind: "resolved", code: "SPK-GW" });
    });

    it("resolves Thai and English names to the code", () => {
        expect(resolveImportPlace("ลาดกระบัง26", hubs)).toEqual({ kind: "resolved", code: "SPK890103" });
        expect(resolveImportPlace("J&T EXPRESS บางปู", hubs)).toEqual({ kind: "resolved", code: "SPK-GW" });
        expect(resolveImportPlace("j&t  express bang pu", hubs)).toEqual({ kind: "resolved", code: "SPK-GW" });
    });

    it("resolves SOC spellings to the SOC key", () => {
        expect(resolveImportPlace("SOCE (บัวโรย)", hubs)).toEqual({ kind: "resolved", code: "SOCE" });
        expect(resolveImportPlace("socn", hubs)).toEqual({ kind: "resolved", code: "SOCN" });
    });

    it("resolves 'CODE-name' and 'CODE - name'", () => {
        expect(resolveImportPlace("SPK890103-ลาดกระบัง26", hubs)).toEqual({ kind: "resolved", code: "SPK890103" });
        expect(resolveImportPlace("SPK890174 - ห้วยขวาง10", hubs)).toEqual({ kind: "resolved", code: "SPK890174" });
    });

    it("does not guess: a name shared by two codes is ambiguous", () => {
        expect(resolveImportPlace("Same Name", hubs)).toEqual({ kind: "ambiguous", codes: ["DUP-1", "DUP-2"] });
    });

    it("reports unknown and blank places as not found", () => {
        expect(resolveImportPlace("วัฒนา15", hubs)).toEqual({ kind: "notFound" });
        expect(resolveImportPlace("", hubs)).toEqual({ kind: "notFound" });
        // The old FM rule turned any value containing "E" into SOC-E — never again.
        expect(resolveImportPlace("EXPRESS", hubs)).toEqual({ kind: "notFound" });
    });
});
