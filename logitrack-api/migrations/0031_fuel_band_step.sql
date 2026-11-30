-- ADR 0032 (main's ADR 0029): base-price rate cards stepped by fuel bands, opted in per customer (CJSF).
--   customers.fuel_pricing_*          the opt-in and its contract terms (Firestore customers.fuelPricing); the forms offer them
--   customer_rate_entries.price_basis what rate_thb means: 'final' (fuel included, every earlier row) or 'base'
--   customer_fuel_rate_adjustments    a 'base_band_step' round: its band index and the terms copied onto it at announcement
--   trip_billing_snapshots            the band-step provenance of a price (billingFuelPricingModel / BandStep / StepBasisPoints)
-- A band-step round may load without its step or terms (a broken Firestore map): pricing refuses it loudly
-- (invalid_band_step_round) instead of falling back to a multiplier/add round. The API never writes one.
-- +goose Up
ALTER TABLE customers
  ADD COLUMN fuel_pricing_model             text CHECK (fuel_pricing_model IN ('base_band_step')),
  ADD COLUMN fuel_pricing_anchor_lower_thb  numeric(8,2),
  ADD COLUMN fuel_pricing_band_width_thb    numeric(8,2) CHECK (fuel_pricing_band_width_thb > 0),
  ADD COLUMN fuel_pricing_step_basis_points int CHECK (fuel_pricing_step_basis_points BETWEEN 1 AND 9999),
  ADD COLUMN fuel_pricing_round_to_thb      numeric(8,2) CHECK (fuel_pricing_round_to_thb > 0),
  ADD CONSTRAINT customers_fuel_pricing_terms CHECK (
    (fuel_pricing_model IS NULL) = (fuel_pricing_anchor_lower_thb IS NULL) AND
    (fuel_pricing_model IS NULL) = (fuel_pricing_band_width_thb IS NULL) AND
    (fuel_pricing_model IS NULL) = (fuel_pricing_step_basis_points IS NULL) AND
    (fuel_pricing_model IS NULL) = (fuel_pricing_round_to_thb IS NULL));

ALTER TABLE customer_rate_entries
  ADD COLUMN price_basis text NOT NULL DEFAULT 'final' CHECK (price_basis IN ('base','final'));

ALTER TABLE customer_fuel_rate_adjustments
  ADD COLUMN pricing_model               text CHECK (pricing_model IN ('base_band_step')),
  ADD COLUMN band_step                   int CHECK (band_step BETWEEN -1000 AND 1000),
  ADD COLUMN band_step_anchor_lower_thb  numeric(8,2),
  ADD COLUMN band_step_width_thb         numeric(8,2) CHECK (band_step_width_thb > 0),
  ADD COLUMN band_step_basis_points      int CHECK (band_step_basis_points BETWEEN 1 AND 9999),
  ADD COLUMN band_step_round_to_thb      numeric(8,2) CHECK (band_step_round_to_thb > 0),
  ADD CONSTRAINT customer_fuel_adj_band_step CHECK (
    (pricing_model IS NOT NULL OR (band_step IS NULL AND band_step_anchor_lower_thb IS NULL)) AND
    (band_step_anchor_lower_thb IS NULL) = (band_step_width_thb IS NULL) AND
    (band_step_anchor_lower_thb IS NULL) = (band_step_basis_points IS NULL) AND
    (band_step_anchor_lower_thb IS NULL) = (band_step_round_to_thb IS NULL));

ALTER TABLE trip_billing_snapshots
  ADD COLUMN fuel_pricing_model     text CHECK (fuel_pricing_model IN ('base_band_step')),
  ADD COLUMN fuel_band_step         int,
  ADD COLUMN fuel_step_basis_points int;

-- Rows loaded before 0031 carry the defaults above; the next ETL load of their document fills them in.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION trg_announcement_void_only() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb;
  n jsonb;
BEGIN
  -- An ETL load (app.etl_load) may fill the pricing columns of 0031 on a live row loaded before them, and only those.
  IF app_etl_load() AND NOT OLD.voided AND
     (to_jsonb(OLD) - 'updated_at' - ARRAY['price_basis','pricing_model','band_step','band_step_anchor_lower_thb',
       'band_step_width_thb','band_step_basis_points','band_step_round_to_thb']) IS NOT DISTINCT FROM
     (to_jsonb(NEW) - 'updated_at' - ARRAY['price_basis','pricing_model','band_step','band_step_anchor_lower_thb',
       'band_step_width_thb','band_step_basis_points','band_step_round_to_thb']) THEN
    RETURN NEW;
  END IF;
  IF OLD.voided THEN
    RAISE EXCEPTION '% row % is already voided', TG_TABLE_NAME, OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.voided IS DISTINCT FROM true OR NEW.voided_at IS NULL OR NEW.voided_by IS NULL THEN
    RAISE EXCEPTION '% rows are immutable; insert a new row or void this one', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  o := to_jsonb(OLD) - 'voided' - 'voided_at' - 'voided_by' - 'voided_reason' - 'updated_at';
  n := to_jsonb(NEW) - 'voided' - 'voided_at' - 'voided_by' - 'voided_reason' - 'updated_at';
  IF o IS DISTINCT FROM n THEN
    RAISE EXCEPTION '% void may not change other columns', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION trg_announcement_void_only() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb;
  n jsonb;
BEGIN
  IF OLD.voided THEN
    RAISE EXCEPTION '% row % is already voided', TG_TABLE_NAME, OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.voided IS DISTINCT FROM true OR NEW.voided_at IS NULL OR NEW.voided_by IS NULL THEN
    RAISE EXCEPTION '% rows are immutable; insert a new row or void this one', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  o := to_jsonb(OLD) - 'voided' - 'voided_at' - 'voided_by' - 'voided_reason' - 'updated_at';
  n := to_jsonb(NEW) - 'voided' - 'voided_at' - 'voided_by' - 'voided_reason' - 'updated_at';
  IF o IS DISTINCT FROM n THEN
    RAISE EXCEPTION '% void may not change other columns', TG_TABLE_NAME
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;
-- +goose StatementEnd
ALTER TABLE trip_billing_snapshots DROP COLUMN fuel_step_basis_points, DROP COLUMN fuel_band_step, DROP COLUMN fuel_pricing_model;
ALTER TABLE customer_fuel_rate_adjustments DROP CONSTRAINT customer_fuel_adj_band_step, DROP COLUMN band_step_round_to_thb,
  DROP COLUMN band_step_basis_points, DROP COLUMN band_step_width_thb, DROP COLUMN band_step_anchor_lower_thb,
  DROP COLUMN band_step, DROP COLUMN pricing_model;
ALTER TABLE customer_rate_entries DROP COLUMN price_basis;
ALTER TABLE customers DROP CONSTRAINT customers_fuel_pricing_terms, DROP COLUMN fuel_pricing_round_to_thb,
  DROP COLUMN fuel_pricing_step_basis_points, DROP COLUMN fuel_pricing_band_width_thb, DROP COLUMN fuel_pricing_anchor_lower_thb,
  DROP COLUMN fuel_pricing_model;
