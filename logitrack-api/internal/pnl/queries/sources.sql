-- The source rows of one P&L range (GET /v1/pnl/sources, spec §4.1): the reads main's pnlSources.ts made against
-- Firestore, in one request. Every statement runs in db.WithPrincipal: RLS decides which rows the staff member
-- reaches (the own fleet reaches its carriers' operational rows; those trucks count as subcontractor trucks). The
-- compute stays in the browser (lib/pnlCompute.ts, ADR 0031 §9); nothing here is stored.

-- name: SourceTrips :many
-- Trips by created_at (the Depart axis) of the widened range; the P&L month comes from check-in later (ADR 0031 §7).
SELECT t.id, t.status, t.truck_id, k.truck_id AS task_truck_id, t.driver_id,
       coalesce(nullif(btrim(d.full_name_th), ''), btrim(d.first_name || ' ' || d.last_name), '')::text AS driver_name,
       coalesce(t.billing_party_id, k.billing_party_id, k.source_linked_party_id, k.destination_linked_party_id) AS party_id,
       b.estimate_thb, k.check_in_at, t.delivered_at, t.origin_raw, t.destination_raw,
       b.lookup_hub_code, b.lookup_destination_code, k.truck_type AS task_truck_type, t.vehicle_class,
       coalesce(t.job_category, k.job_category) AS job_category, t.task_id, k.helper_driver_id, k.plan_at
FROM trip_records t
LEFT JOIN tasks k ON k.id = t.task_id
LEFT JOIN trip_billing_snapshots b ON b.trip_id = t.id
LEFT JOIN drivers d ON d.id = t.driver_id
WHERE t.created_at >= sqlc.arg(from_at) AND t.created_at < sqlc.arg(to_at)
ORDER BY t.created_at, t.id;

-- name: SourceStopBreakdown :many
-- billingMultiDeliveryBreakdown[] of priced multi-drop trips: the stops of a trip without a task.
SELECT trip_id, destination_code FROM trip_billing_stop_breakdown
WHERE trip_id = ANY (sqlc.arg(trip_ids)::uuid[])
ORDER BY trip_id, stop_index;

-- name: SourceStandby :many
-- Standby events by ended_at (±1 day of the range), as main read them.
SELECT s.id, s.status, s.truck_id, k.truck_id AS task_truck_id, s.driver_id,
       coalesce(nullif(btrim(d.full_name_th), ''), btrim(d.first_name || ' ' || d.last_name), '')::text AS driver_name,
       coalesce(s.customer_party_id, s.billing_party_id, k.billing_party_id, k.source_linked_party_id,
                k.destination_linked_party_id) AS party_id,
       s.billing_estimate_thb, s.started_at, s.ended_at, s.created_at, s.task_id, k.helper_driver_id, k.check_in_at, k.plan_at
FROM standby_records s
LEFT JOIN tasks k ON k.id = s.task_id
LEFT JOIN drivers d ON d.id = s.driver_id
WHERE s.ended_at >= sqlc.arg(from_at) AND s.ended_at < sqlc.arg(to_at)
ORDER BY s.ended_at, s.id;

-- name: SourceTasks :many
-- Tasks planned in the widened range (helper-day windows) plus every task a loaded trip or standby names.
SELECT k.id, k.driver_id, k.helper_driver_id, k.check_in_at, k.plan_at, k.source_hub_raw, k.destination_raw,
       k.is_multi_delivery
FROM tasks k
WHERE (k.plan_at >= sqlc.arg(from_at) AND k.plan_at < sqlc.arg(to_at))
   OR k.id = ANY (sqlc.arg(task_ids)::uuid[])
ORDER BY k.plan_at, k.id;

-- name: SourceTaskStops :many
SELECT task_id, destination_raw FROM task_delivery_stops
WHERE task_id = ANY (sqlc.arg(task_ids)::uuid[])
ORDER BY task_id, stop_index;

-- name: SourceTrucks :many
SELECT id, tenant_id, license_plate, ownership_type, status, insurance_premium_thb, tax_expense_thb
FROM trucks ORDER BY license_plate, id;

-- name: SourceDistances :many
SELECT h.source_id::text AS hub_code, d.soc_key, d.direction, d.distance_km
FROM hub_soc_distances d JOIN hubs h ON h.id = d.hub_id
ORDER BY d.id;

-- name: SourceHubs :many
SELECT source_id::text AS code, name_th, name_en FROM hubs ORDER BY source_id, id;

-- name: SourceExpenses :many
-- Fuel and other vehicle expenses; the fuel look-back (60 days before the range) anchors the first fill-to-fill.
SELECT id, truck_id, truck_license_plate_snapshot, expense_type, category, expense_at, amount_thb, status,
       volume_liters, odometer_km
FROM vehicle_expenses
WHERE expense_at >= sqlc.arg(from_at) AND expense_at < sqlc.arg(to_at)
ORDER BY expense_at, id;

-- name: SourceMaintenance :many
SELECT id, truck_id, maintenance_type, status, end_date, check_out_at, start_date, total_cost_thb, cost_labor_thb,
       cost_parts_thb, invoice_amount_thb, payment_method, driver_submitted
FROM maintenance_records ORDER BY start_date, id;

-- name: SourceRenewals :many
SELECT id, truck_id, tx_type, amount_thb, tx_date FROM transactions
WHERE tx_type IN ('insurance', 'tax') AND truck_id IS NOT NULL
ORDER BY tx_date, id;

-- name: SourceParties :many
-- Every billing party a loaded row names, with its display name and date basis (ADR 0027).
SELECT bp.id, bp.billing_date_basis, coalesce(c.name, c.code::text, tn.name_th, '')::text AS name
FROM billing_parties bp
LEFT JOIN customers c ON c.id = bp.customer_id
LEFT JOIN tenants tn ON tn.id = bp.tenant_id
WHERE bp.id = ANY (sqlc.arg(ids)::uuid[]) OR bp.billing_date_basis = 'plan'
ORDER BY bp.id;
