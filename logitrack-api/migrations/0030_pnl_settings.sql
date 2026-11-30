-- 0030_pnl_settings.sql: the P&L settings of ADR 0031 (spec shared-docs/specs/per-trip-pnl.md §4.2), the Firestore
-- collections pnl_rates and pnl_fixed_costs. Never edit this file once it is merged; follow-ups take the next number.
--
-- Both tables are announcement rows like the rate cards (ADR 0009 §1, firestore.rules on main: create, void-only
-- update, no delete): a change is a new row with a later effective date, a mistake is voided
-- (trg_announcement_void_only), nothing is deleted. Dates stay Bangkok calendar values: a rate starts on a day
-- (effective_from_date), a fixed-cost version on a month ('yyyy-MM' text, as transactions.pay_period), so no instant
-- can move an overnight trip onto the wrong setting.
--
-- Tenant rows, carrier-internal (Appendix C §C.3.0 family 2): the P&L of the carrier that owns them; tenant_source
-- 'form' (the own fleet for the legacy rows, ETL). A fixed-cost item is the set of versions sharing item_key: the first
-- version takes a fresh key (the default), later versions (amount change, stop) repeat it; a legacy item keeps its
-- Firestore itemId.
-- Depends on: 0001 (triggers, RLS generator), 0002 (tenants, users), 0003 (trucks).
-- +goose Up
CREATE TABLE pnl_rates (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  legacy_doc_id       text,
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  tenant_source       text NOT NULL DEFAULT 'form' CHECK (tenant_source IN ('task','trip','driver','truck','self','form','quarantine')),
  kind                text NOT NULL CHECK (kind IN ('driver_trip','driver_standby','helper_day','maint_service_km','maint_tyre_km')),
  amount_thb          numeric(14,2) NOT NULL CHECK (amount_thb >= 0 AND amount_thb <= 10000000),
  effective_from_date date NOT NULL,                       -- Bangkok day the rate starts
  note                text,
  created_by          uuid REFERENCES users(id),
  created_by_name     text,                                -- display name at the time (legacy createdByName)
  created_at          timestamptz NOT NULL DEFAULT now(),  -- tie-break of two rows of one day (the later wins)
  updated_at          timestamptz NOT NULL DEFAULT now(),
  voided              boolean NOT NULL DEFAULT false,
  voided_at           timestamptz,
  voided_by           uuid REFERENCES users(id),           -- required for new voids by the trigger
  voided_reason       text,
  CHECK (NOT voided OR voided_at IS NOT NULL)
);
CREATE UNIQUE INDEX pnl_rates_legacy ON pnl_rates (legacy_doc_id) WHERE legacy_doc_id IS NOT NULL;
CREATE INDEX pnl_rates_tenant ON pnl_rates (tenant_id, effective_from_date DESC, created_at DESC);
CREATE TRIGGER pnl_rates_set_updated_at BEFORE UPDATE ON pnl_rates
  FOR EACH ROW EXECUTE FUNCTION trg_set_updated_at();
CREATE TRIGGER pnl_rates_void_only BEFORE UPDATE ON pnl_rates
  FOR EACH ROW EXECUTE FUNCTION trg_announcement_void_only();
CREATE TRIGGER pnl_rates_no_delete BEFORE DELETE ON pnl_rates
  FOR EACH ROW EXECUTE FUNCTION trg_forbid_mutation();

CREATE TABLE pnl_fixed_costs (                             -- one row per VERSION of a fixed-cost item
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  legacy_doc_id        text,
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  tenant_source        text NOT NULL DEFAULT 'form' CHECK (tenant_source IN ('task','trip','driver','truck','self','form','quarantine')),
  item_key             text NOT NULL DEFAULT (uuidv7()::text),   -- shared by the versions of one item (legacy: itemId)
  name                 text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 120),
  category             text NOT NULL CHECK (category IN ('installment','cmi','vehicle_tax','gps','accounting','audit','sso',
                                                         'bonus','battery','other','custom')),
  category_label       text CHECK (char_length(category_label) <= 60),   -- owner-named category ('custom')
  scope                text NOT NULL CHECK (scope IN ('truck','company')),
  truck_id             uuid REFERENCES trucks(id),
  truck_plate_snapshot text,                                -- display string as entered
  frequency            text NOT NULL CHECK (frequency IN ('monthly','yearly')),
  amount_thb           numeric(14,2) NOT NULL CHECK (amount_thb >= 0 AND amount_thb <= 10000000),
  effective_from_month text NOT NULL CHECK (effective_from_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  effective_to_month   text CHECK (effective_to_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  is_stop              boolean NOT NULL DEFAULT false,      -- tombstone version: the item ends from effective_from_month
  note                 text,
  created_by           uuid REFERENCES users(id),
  created_by_name      text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  voided               boolean NOT NULL DEFAULT false,
  voided_at            timestamptz,
  voided_by            uuid REFERENCES users(id),
  voided_reason        text,
  CHECK (NOT voided OR voided_at IS NOT NULL),
  CHECK ((scope = 'truck') = (truck_id IS NOT NULL)),
  CHECK (category NOT IN ('cmi','vehicle_tax') OR scope = 'truck'),
  CHECK (category <> 'custom' OR btrim(coalesce(category_label, '')) <> ''),
  CHECK (effective_to_month IS NULL OR effective_to_month >= effective_from_month),
  CHECK (NOT is_stop OR effective_to_month IS NULL)
);
CREATE UNIQUE INDEX pnl_fixed_costs_legacy ON pnl_fixed_costs (legacy_doc_id) WHERE legacy_doc_id IS NOT NULL;
CREATE INDEX pnl_fixed_costs_tenant ON pnl_fixed_costs (tenant_id, item_key, effective_from_month DESC);
CREATE TRIGGER pnl_fixed_costs_set_updated_at BEFORE UPDATE ON pnl_fixed_costs
  FOR EACH ROW EXECUTE FUNCTION trg_set_updated_at();
CREATE TRIGGER pnl_fixed_costs_void_only BEFORE UPDATE ON pnl_fixed_costs
  FOR EACH ROW EXECUTE FUNCTION trg_announcement_void_only();
CREATE TRIGGER pnl_fixed_costs_no_delete BEFORE DELETE ON pnl_fixed_costs
  FOR EACH ROW EXECUTE FUNCTION trg_forbid_mutation();

-- +goose StatementBegin
DO $$ BEGIN
  CALL app_rls_tenant_table('pnl_rates');
  CALL app_rls_tenant_table('pnl_fixed_costs');
END $$;
-- +goose StatementEnd

-- The privileges 0009 gives the void-only rate tables (§A.1.8): no DELETE for either writing role.
GRANT SELECT, INSERT, UPDATE ON pnl_rates, pnl_fixed_costs TO logitrack_app, logitrack_etl;
GRANT SELECT ON pnl_rates, pnl_fixed_costs TO logitrack_readonly;

-- +goose Down
DROP TABLE pnl_fixed_costs;
DROP TABLE pnl_rates;
