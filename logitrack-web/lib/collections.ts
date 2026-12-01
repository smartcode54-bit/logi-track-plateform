/**
 * Firebase Firestore Collection Names
 * 
 * IMPORTANT: Always use these constants instead of hardcoded strings
 * to prevent typos and enable easy refactoring.
 * 
 * @example
 * import { COLLECTIONS } from "@/lib/collections";
 * const docRef = doc(db, COLLECTIONS.USERS, id);
 */

export const COLLECTIONS = {
    /** User accounts and profiles */
    USERS: "users",

    /** Collection for both First Mile and Line Haul tasks */
    TASKS: "tasks",

    /** Truck/vehicle inventory */
    TRUCKS: "trucks",

    /** Subcontractor companies/individuals */
    SUBCONTRACTORS: "subcontractors",

    /** Customers / LSPs (for billing, driver IDs – e.g. SPX) */
    CUSTOMERS: "customers",

    /** Driver-to-truck assignments */
    ASSIGNMENTS: "truckAssignment",

    /** Drivers personnel */
    DRIVERS: "drivers",

    /** Waitlist signups */
    WAITLIST: "waitlist",

    /** Financial transactions (Tax, Insurance, Maintenance) */
    TRANSACTIONS: "transactions",

    /** Maintenance history records */
    MAINTENANCE: "maintenance",

    /** Trip records (driver jobs - first_mile / line_haul) */
    TRIP_RECORDS: "trip_records",

    /** Customer-specific billing rate rows (Hub -> destination -> vehicle class) */
    CUSTOMER_RATE_ENTRIES: "customer_rate_entries",

    /** Customer fuel-linked billing adjustments by effective date */
    CUSTOMER_FUEL_RATE_ADJUSTMENTS: "customer_fuel_rate_adjustments",

    /** Customer service fees (extra stop, waiting time, special handling, etc.) */
    CUSTOMER_SERVICE_FEES: "customer_service_fees",

    /** Bangchak retail fuel snapshots (doc id yyyy-MM Bangkok; refreshed daily + manual sync) */
    FUEL_MONTHLY_SNAPSHOTS: "fuel_monthly_snapshots",
    /** Bangchak daily price history (doc id yyyy-MM-dd Bangkok; written once per day, never overwritten) */
    FUEL_DAILY_SNAPSHOTS: "fuel_daily_snapshots",

    /** Hub and SOC locations (pickup/delivery points) */
    HUBS: "hubs",

    /** Cached driving distance/duration from each Hub to each SOC (Google Distance Matrix) */
    HUB_SOC_DISTANCES: "hub_soc_distances",

    /** Cached driving distance/duration from each SOC to each Hub (Google Distance Matrix) — แยกจาก hub_soc_distances */
    SOC_HUB_DISTANCES: "soc_hub_distances",

    /** Vehicle expenses (fuel refills, other expenses from mobile) */
    VEHICLE_EXPENSES: "vehicle_expenses",

    /** Admin–driver chat rooms */
    CHATS: "chats",

    /** Incident reports (delivery delay / problem reports from driver or admin) */
    INCIDENT_REPORTS: "incidentReport",

    /** Standby records (driver checked-in but no delivery jobs available) */
    STANDBY_RECORDS: "standby_records",

    /**
     * Broadcast history (admin sends; drivers read).
     * Field list: `lib/broadcastFirestore.ts` (`BroadcastFirestoreDoc`).
     */
    BROADCASTS: "broadcasts",

    /** System metadata (e.g. distances_last_calculated) */
    METADATA: "metadata",

    /** Role-permission overrides (doc ID = roleId) */
    PERMISSIONS_CONFIG: "permissions_config",

    /** GPS vehicle locations synced from Cartrack */
    VEHICLE_LOCATIONS: "vehicle_locations",
    /** Our own GPS tracker devices (ADR 0032) — admin read; written by callables only */
    GPS_DEVICES: "gps_devices",
    /** Route history from our GPS trackers, one doc per uploaded batch (ADR 0032) */
    GPS_TRACKS: "gps_tracks",

    /** Holiday calendar (admin-defined) */
    HOLIDAYS: "holidays",

    /** Driver leave requests (sick, annual, etc.) */
    LEAVE_REQUESTS: "leave_requests",

    /** Payroll records (net pay, earnings, deductions) — reused by driver compensation */
    PAYROLL: "payroll",

    /** Driver compensation config (effective-dated rates/tiers/SSO/penalty types) */
    DRIVER_COMPENSATION_CONFIG: "driver_compensation_config",

    /** Driver penalties (deductions, installment-capable) feeding payroll */
    DRIVER_PENALTIES: "driver_penalties",

    /** Security / audit events (append via Cloud Functions only; client read with audit capability) */
    SECURITY_EVENTS: "security_events",

    /** Standby billing rates (fixed rate per event, per customer, by effective date) */
    STANDBY_RATE_ENTRIES: "standby_rate_entries",

    /** Billing statements / invoice registry (one doc per invoice generated) */
    BILLING_STATEMENTS: "billing_statements",

    /** Sequential invoice counters (one doc per customer+period, e.g. "abc123_202606") */
    BILLING_COUNTERS: "billing_counters",

    /**
     * Company profiles (one doc per legal entity).
     * companyType = "owner"  → the logistics operator
     * companyType = "subcontractor" → partner tenants
     */
    COMPANIES: "companies",

    /** App-wide settings, one doc per concern (see MOBILE_APP_SETTINGS_DOC) */
    SETTINGS: "settings",

    /**
     * P&L per-unit rates (ADR 0031): driver per trip, helper per helper-day, maintenance ฿/km
     * (servicing + tyres). Append-only, effective-dated by `effectiveFrom` (yyyy-MM-dd string).
     */
    PNL_RATES: "pnl_rates",

    /**
     * P&L fixed-cost list (ADR 0031): one doc per VERSION of an item (`itemId` shared by versions).
     * Append-only, effective-dated by `effectiveFromMonth` (yyyy-MM string).
     */
    PNL_FIXED_COSTS: "pnl_fixed_costs",
} as const;

/**
 * Doc id under COLLECTIONS.SETTINGS holding the driver-app release state.
 *
 * Two writers with deliberately disjoint fields — see
 * shared-docs/adr/0007-mobile-forced-update-pipeline.md:
 *  - `scripts/publish-mobile-release.mjs` writes `latestVersion` and everything about the built APK.
 *  - The admin page writes `minAllowedVersion` (the floor that actually blocks the app).
 * The release script must never touch `minAllowedVersion`, or publishing a build would lock out the
 * fleet without anyone deciding to.
 */
export const MOBILE_APP_SETTINGS_DOC = "mobile_app";

/** Type for collection names */
export type CollectionName = typeof COLLECTIONS[keyof typeof COLLECTIONS];
