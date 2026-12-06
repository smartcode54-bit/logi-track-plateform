import { describe, expect, it } from "vitest";
import { customerSchema, type Customer } from "@/validate/customerSchema";
import { customerFormValues, customerInputFromForm, type CustomerDTO } from "./customers";

const form: Customer = { code: "cjsf", name: "CJSF", driverIdTypes: [] };
const terms = { model: "base_band_step" as const, anchorBandLowerThb: 42, bandWidthThb: 2, stepBasisPoints: 70, roundToThb: 5 };

describe("customer fuelPricing (ADR 0032)", () => {
    it("always sends it: null switches the customer back to legacy pricing", () => {
        expect(customerInputFromForm(form).fuelPricing).toBeNull();
        expect(customerInputFromForm({ ...form, fuelPricing: terms }).fuelPricing).toEqual(terms);
    });

    it("sends numbers for the typed terms", () => {
        const parsed = customerSchema.parse({ ...form, fuelPricing: { ...terms, anchorBandLowerThb: "42", stepBasisPoints: "70" } });
        expect(customerInputFromForm(parsed).fuelPricing).toEqual(terms);
    });

    it("rejects broken terms", () => {
        expect(customerSchema.safeParse({ ...form, fuelPricing: { ...terms, stepBasisPoints: 0.7 } }).success).toBe(false);
        expect(customerSchema.safeParse({ ...form, fuelPricing: { ...terms, bandWidthThb: 0 } }).success).toBe(false);
    });

    it("round-trips a stored customer", () => {
        const dto = { code: "CJSF", name: "CJSF", driverIdTypes: [], billingDateBasis: "plan", fuelPricing: terms } as unknown as CustomerDTO;
        expect(customerFormValues(dto).fuelPricing).toEqual(terms);
        expect(customerInputFromForm(customerFormValues(dto)).fuelPricing).toEqual(terms);
        expect(customerFormValues({ ...dto, fuelPricing: null }).fuelPricing).toBeUndefined();
    });
});
