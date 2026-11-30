-- P&L settings (ADR 0031 §3/§5/§6/§8, migration 0030): announcement rows, created or voided, never edited or deleted.
-- Every statement runs in db.WithPrincipal (RLS G-tenant); the lists name the acting tenant so a carrier's settings
-- in the own fleet's reach never reach the own fleet's P&L.

-- name: ListRates :many
SELECT id, kind, amount_thb, effective_from_date, note, created_by, created_by_name, created_at,
       voided, voided_at, voided_by, voided_reason
FROM pnl_rates
WHERE tenant_id = sqlc.arg(tenant_id)
ORDER BY effective_from_date DESC, created_at DESC, id DESC;

-- name: GetRate :one
SELECT id, kind, amount_thb, effective_from_date, note, created_by, created_by_name, created_at,
       voided, voided_at, voided_by, voided_reason
FROM pnl_rates WHERE id = sqlc.arg(id);

-- name: InsertRate :one
INSERT INTO pnl_rates (tenant_id, kind, amount_thb, effective_from_date, note, created_by, created_by_name)
VALUES (sqlc.arg(tenant_id), sqlc.arg(kind), sqlc.arg(amount_thb), sqlc.arg(effective_from_date), sqlc.narg(note),
        sqlc.narg(created_by), sqlc.narg(created_by_name))
RETURNING id;

-- name: LockRate :one
SELECT id, tenant_id, voided FROM pnl_rates WHERE id = sqlc.arg(id) FOR UPDATE;

-- name: VoidRate :exec
UPDATE pnl_rates SET voided = true, voided_at = sqlc.arg(voided_at), voided_by = sqlc.arg(voided_by),
  voided_reason = sqlc.arg(reason)
WHERE id = sqlc.arg(id);

-- name: ListFixedCosts :many
SELECT id, item_key, name, category, category_label, scope, truck_id, truck_plate_snapshot, frequency, amount_thb,
       effective_from_month, effective_to_month, is_stop, note, created_by, created_by_name, created_at,
       voided, voided_at, voided_by, voided_reason
FROM pnl_fixed_costs
WHERE tenant_id = sqlc.arg(tenant_id)
ORDER BY item_key, effective_from_month DESC, created_at DESC, id DESC;

-- name: GetFixedCost :one
SELECT id, item_key, name, category, category_label, scope, truck_id, truck_plate_snapshot, frequency, amount_thb,
       effective_from_month, effective_to_month, is_stop, note, created_by, created_by_name, created_at,
       voided, voided_at, voided_by, voided_reason
FROM pnl_fixed_costs WHERE id = sqlc.arg(id);

-- name: FixedCostItemExists :one
SELECT EXISTS (SELECT 1 FROM pnl_fixed_costs WHERE tenant_id = sqlc.arg(tenant_id) AND item_key = sqlc.arg(item_key));

-- name: InsertFixedCost :one
-- A NULL item_key starts a new item (the column default); a given one adds a version to that item.
INSERT INTO pnl_fixed_costs (tenant_id, item_key, name, category, category_label, scope, truck_id, truck_plate_snapshot,
  frequency, amount_thb, effective_from_month, effective_to_month, is_stop, note, created_by, created_by_name)
VALUES (sqlc.arg(tenant_id), COALESCE(sqlc.narg(item_key)::text, uuidv7()::text), sqlc.arg(name), sqlc.arg(category),
  sqlc.narg(category_label), sqlc.arg(scope), sqlc.narg(truck_id), sqlc.narg(truck_plate_snapshot), sqlc.arg(frequency),
  sqlc.arg(amount_thb), sqlc.arg(effective_from_month), sqlc.narg(effective_to_month), sqlc.arg(is_stop), sqlc.narg(note),
  sqlc.narg(created_by), sqlc.narg(created_by_name))
RETURNING id;

-- name: LockFixedCost :one
SELECT id, tenant_id, voided FROM pnl_fixed_costs WHERE id = sqlc.arg(id) FOR UPDATE;

-- name: VoidFixedCost :exec
UPDATE pnl_fixed_costs SET voided = true, voided_at = sqlc.arg(voided_at), voided_by = sqlc.arg(voided_by),
  voided_reason = sqlc.arg(reason)
WHERE id = sqlc.arg(id);

-- name: TruckPlate :one
-- The truck of a per-truck item, read under RLS: a foreign-key check ignores RLS, so a truck outside the
-- writer's reach must be refused here.
SELECT license_plate FROM trucks WHERE id = sqlc.arg(id);

-- name: ActorName :one
SELECT coalesce(nullif(btrim(display_name), ''), email::text, '')::text AS name FROM users WHERE id = sqlc.arg(id);
