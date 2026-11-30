package etl

import (
	"regexp"
	"strings"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/tenancy"
)

// The P&L settings of ADR 0031 (main 3.7.2, migration 0030): announcement rows of the own fleet (tenant_source
// 'form', as the rate cards), void only. Dates were Bangkok calendar strings in Firestore (effectiveFrom yyyy-MM-dd,
// effectiveFromMonth / effectiveToMonth yyyy-MM) and stay calendar values. A document outside the vocabularies of
// validate/pnlSettingsSchema.ts (the firestore.rules create checks of main) is rejected: a guessed value would price
// a month wrong.

var pnlMonthKey = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)

// loadPnlRate: pnl_rates/{id} -> pnl_rates (kind, amountThb, effectiveFrom, note, createdBy/createdByName, void).
func loadPnlRate(c *docCtx) error {
	kind, ok := c.vocab("kind", "driver_trip", "driver_standby", "helper_day", "maint_service_km", "maint_tyre_km")
	if !ok || kind == "" {
		return c.reject("kind", ReasonStatusOutOfVocab, "pnl_rates.kind is NOT NULL and in the P&L rate kinds", c.get("kind"))
	}
	amount, ok, err := c.requiredMoney("amountThb", "pnl_rates.amount_thb", true)
	if !ok {
		return err
	}
	day := c.date("effectiveFrom")
	if day == nil {
		return c.reject("effectiveFrom", ReasonMissingRequired, "pnl_rates.effective_from_date is NOT NULL (yyyy-MM-dd)", c.get("effectiveFrom"))
	}
	v, err := c.voidOf()
	if err != nil {
		return err
	}
	by, err := c.user("createdBy", c.str("createdBy"))
	if err != nil {
		return err
	}
	r := newRow("pnl_rates").set("tenant_id", c.ownFleet()).set("tenant_source", "form").set("kind", kind).
		set("amount_thb", numeric2(amount)).set("effective_from_date", *day).set("note", c.text("note")).
		set("created_by", by).set("created_by_name", c.text("createdByName"))
	c.times(r)
	id, err := c.upsertAnnouncement(r, v)
	if err != nil {
		return err
	}
	c.tenantSource = tenancy.SourceForm
	c.done("pnl_rates", id)
	return nil
}

// loadPnlFixedCost: pnl_fixed_costs/{id}, one version of an item -> pnl_fixed_costs. item_key is the legacy itemId (the
// first version's doc id), so the versions of one item stay together; a per-truck version whose truck does not
// resolve is rejected (the CHECK needs the truck, and the cost would land on no truck).
func loadPnlFixedCost(c *docCtx) error {
	name := c.text("name")
	if name == nil {
		return c.reject("name", ReasonMissingRequired, "pnl_fixed_costs.name is NOT NULL", nil)
	}
	category, ok := c.vocab("category", "installment", "cmi", "vehicle_tax", "gps", "accounting", "audit", "sso", "bonus",
		"battery", "other", "custom")
	if !ok || category == "" {
		return c.reject("category", ReasonStatusOutOfVocab, "pnl_fixed_costs.category is NOT NULL and in the P&L categories", c.get("category"))
	}
	label := c.text("categoryLabel")
	if category != "custom" {
		label = nil
	} else if label == nil {
		return c.reject("categoryLabel", ReasonMissingRequired, "a custom category needs its name", nil)
	}
	scope, ok := c.vocab("scope", "truck", "company")
	if !ok || scope == "" || (scope != "truck" && (category == "cmi" || category == "vehicle_tax")) {
		return c.reject("scope", ReasonStatusOutOfVocab, "pnl_fixed_costs.scope is truck or company (truck for cmi and vehicle_tax)", c.get("scope"))
	}
	frequency, ok := c.vocab("frequency", "monthly", "yearly")
	if !ok || frequency == "" {
		return c.reject("frequency", ReasonStatusOutOfVocab, "pnl_fixed_costs.frequency is monthly or yearly", c.get("frequency"))
	}
	amount, ok, err := c.requiredMoney("amountThb", "pnl_fixed_costs.amount_thb", true)
	if !ok {
		return err
	}
	from := strings.TrimSpace(c.str("effectiveFromMonth"))
	if !pnlMonthKey.MatchString(from) {
		return c.reject("effectiveFromMonth", ReasonMissingRequired, "pnl_fixed_costs.effective_from_month is NOT NULL (yyyy-MM)", c.get("effectiveFromMonth"))
	}
	stop := c.isTrue("isStop")
	var to *string
	if s := strings.TrimSpace(c.str("effectiveToMonth")); s != "" && !stop {
		if !pnlMonthKey.MatchString(s) || s < from {
			c.find("effectiveToMonth", ReasonBadTimestamp, "not a yyyy-MM month on or after effectiveFromMonth; loaded open-ended", c.get("effectiveToMonth"))
		} else {
			to = &s
		}
	}
	r := newRow("pnl_fixed_costs")
	if scope == "truck" {
		t, err := c.truck("truckId")
		if err != nil {
			return err
		}
		if !t.ok() {
			return c.reject("truckId", ReasonTruckUnresolved, "a per-truck fixed cost needs its truck", c.get("truckId"))
		}
		r.set("truck_id", t.id).set("truck_plate_snapshot", c.text("truckPlate"))
	}
	item := c.text("itemId")
	if item == nil {
		item = &c.doc.ID
	}
	v, err := c.voidOf()
	if err != nil {
		return err
	}
	by, err := c.user("createdBy", c.str("createdBy"))
	if err != nil {
		return err
	}
	r.set("tenant_id", c.ownFleet()).set("tenant_source", "form").set("item_key", *item).set("name", *name).
		set("category", category).set("category_label", label).set("scope", scope).set("frequency", frequency).
		set("amount_thb", numeric2(amount)).set("effective_from_month", from).set("effective_to_month", to).set("is_stop", stop).
		set("note", c.text("note")).set("created_by", by).set("created_by_name", c.text("createdByName"))
	c.times(r)
	id, err := c.upsertAnnouncement(r, v)
	if err != nil {
		return err
	}
	c.tenantSource = tenancy.SourceForm
	c.done("pnl_fixed_costs", id)
	return nil
}
