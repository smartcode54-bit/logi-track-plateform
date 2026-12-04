import { describe, expect, it } from "vitest";
import { gpsDeviceFormSchema, isValidImei } from "./gpsDeviceSchema";

const GpsDeviceFormSchema = gpsDeviceFormSchema((key) => key);

describe("isValidImei", () => {
    it("accepts a 15-digit IMEI with a valid Luhn digit", () => {
        expect(isValidImei("490154203237518")).toBe(true);
    });

    it("rejects a wrong check digit, wrong length, or non-digits", () => {
        expect(isValidImei("490154203237519")).toBe(false);
        expect(isValidImei("4901542032375")).toBe(false);
        expect(isValidImei("49015420323751X")).toBe(false);
    });
});

describe("GpsDeviceFormSchema", () => {
    it("trims and accepts a valid form", () => {
        const r = GpsDeviceFormSchema.safeParse({ imei: " 490154203237518 ", label: " Truck 1 ", truckId: "" });
        expect(r.success && r.data.imei === "490154203237518" && r.data.label === "Truck 1").toBe(true);
    });

    it("reports the translated message for a bad IMEI", () => {
        const r = GpsDeviceFormSchema.safeParse({ imei: "123", label: "", truckId: "" });
        expect(r.success).toBe(false);
        if (!r.success) expect(r.error.issues[0].message).toBe("gpsDevices.validation.imei");
    });
});
