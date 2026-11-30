package pnl

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/billing/compute"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/clock"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/pnl/pnldb"
)

// MaxSourceMonths bounds one GET /v1/pnl/sources: the year view asks for January to the latest month.
const MaxSourceMonths = 12

// The read windows of main's pnlSources.ts around the range [start, end): trips are read by created_at (Depart)
// and placed by check-in, plan dates of the helper windows reach 10 days back, standby events are read by
// ended_at, and the fuel look-back anchors the first fill-to-fill of the range.
const (
	day             = 24 * time.Hour
	tripBuffer      = 3 * day
	taskLookback    = 10 * day
	standbyBuffer   = 1 * day
	fuelLookback    = 60 * day
	insuranceClaimS = "insurance_claim"
)

// Route is the origin code and the destination codes of a job (PnlRoute).
type Route struct {
	OriginCode       string   `json:"originCode,omitempty"`
	DestinationCodes []string `json:"destinationCodes"`
}

// TripSource is one trip joined with its task and price (PnlTripInput).
type TripSource struct {
	ID              uuid.UUID   `json:"id"`
	Status          string      `json:"status"`
	TruckID         *uuid.UUID  `json:"truckId,omitempty"`
	DriverID        *uuid.UUID  `json:"driverId,omitempty"`
	DriverName      string      `json:"driverName,omitempty"`
	CustomerID      *uuid.UUID  `json:"customerId,omitempty"`
	CustomerName    string      `json:"customerName,omitempty"`
	RevenueThb      *float64    `json:"revenueThb,omitempty"`
	CheckInAt       *time.Time  `json:"checkInAt,omitempty"`
	DeliveredAt     *time.Time  `json:"deliveredAt,omitempty"`
	IsMultiDrop     bool        `json:"isMultiDrop"`
	VehicleClass    *string     `json:"vehicleClass,omitempty"`
	JobCategory     *string     `json:"jobCategory,omitempty"`
	HasTask         bool        `json:"hasTask"`
	HelperDriverIDs []uuid.UUID `json:"helperDriverIds"`
	TaskDate        *time.Time  `json:"taskDate,omitempty"`
	Route
}

// StandbySource is one standby event joined with its task (PnlStandbyInput).
type StandbySource struct {
	ID              uuid.UUID   `json:"id"`
	Status          string      `json:"status"`
	TruckID         *uuid.UUID  `json:"truckId,omitempty"`
	DriverID        *uuid.UUID  `json:"driverId,omitempty"`
	DriverName      string      `json:"driverName,omitempty"`
	CustomerID      *uuid.UUID  `json:"customerId,omitempty"`
	CustomerName    string      `json:"customerName,omitempty"`
	RevenueThb      *float64    `json:"revenueThb,omitempty"`
	StartedAt       *time.Time  `json:"startedAt,omitempty"`
	EndedAt         *time.Time  `json:"endedAt,omitempty"`
	CreatedAt       time.Time   `json:"createdAt"`
	TaskRoute       *Route      `json:"taskRoute"`
	HelperDriverIDs []uuid.UUID `json:"helperDriverIds"`
	TaskCheckInAt   *time.Time  `json:"taskCheckInAt,omitempty"`
	TaskDate        *time.Time  `json:"taskDate,omitempty"`
}

// HelperTask is any loaded task, for the helper-day windows (PnlHelperTaskInput).
type HelperTask struct {
	ID              uuid.UUID   `json:"id"`
	DriverID        *uuid.UUID  `json:"driverId,omitempty"`
	HelperDriverIDs []uuid.UUID `json:"helperDriverIds"`
	CheckInAt       *time.Time  `json:"checkInAt,omitempty"`
	Date            time.Time   `json:"date"`
}

// TruckSource is one truck in reach (PnlTruckInput). A truck of another tenant than the acting one is a carrier's
// truck: subcontractorId names that tenant, so the P&L counts it as a subcontractor truck (ADR 0031 §4).
type TruckSource struct {
	ID               uuid.UUID  `json:"id"`
	Plate            string     `json:"plate"`
	OwnershipType    string     `json:"ownershipType"`
	SubcontractorID  *uuid.UUID `json:"subcontractorId,omitempty"`
	TruckStatus      string     `json:"truckStatus"`
	InsurancePremium *float64   `json:"insurancePremium,omitempty"`
	TaxExpense       *float64   `json:"taxExpense,omitempty"`
}

// Distance is one hub_soc_distances row (PnlDistanceRow): table hub_soc (hub -> SOC) or soc_hub (SOC -> hub).
type Distance struct {
	Table      string  `json:"table"`
	HubID      string  `json:"hubId"`
	SocID      string  `json:"socId"`
	DistanceKm float64 `json:"distanceKm"`
}

// Expense is one vehicle expense (PnlFuelRowInput / PnlOtherExpenseInput); status is lower case (the compute folds it).
type Expense struct {
	ID           uuid.UUID  `json:"id"`
	TruckID      *uuid.UUID `json:"truckId,omitempty"`
	Plate        *string    `json:"plate,omitempty"`
	Date         time.Time  `json:"date"`
	Amount       float64    `json:"amount"`
	Status       string     `json:"status"`
	VolumeLiters *float64   `json:"volumeLiters,omitempty"`
	Odometer     *int32     `json:"odometer,omitempty"`
	Category     *string    `json:"category,omitempty"`
}

// Maintenance is one maintenance record (PnlMaintenanceInput); amountThb is maintenanceDisplayCost.
type Maintenance struct {
	ID              uuid.UUID  `json:"id"`
	TruckID         *uuid.UUID `json:"truckId,omitempty"`
	Type            string     `json:"type"`
	Status          string     `json:"status"`
	EndDate         *string    `json:"endDate,omitempty"`
	CheckOutAt      *time.Time `json:"checkOutAt,omitempty"`
	StartDate       string     `json:"startDate"`
	AmountThb       float64    `json:"amountThb"`
	PaymentMethod   *string    `json:"paymentMethod,omitempty"`
	DriverSubmitted bool       `json:"driverSubmitted"`
}

// Renewal is one insurance or tax renewal of the truck ledger (PnlRenewalInput); date is yyyy-MM-dd.
type Renewal struct {
	ID      uuid.UUID `json:"id"`
	TruckID uuid.UUID `json:"truckId"`
	Type    string    `json:"type"`
	Amount  float64   `json:"amount"`
	Date    string    `json:"date"`
}

// Sources is the data of GET /v1/pnl/sources: PnlInputs without year, month and now, plus the hub labels.
type Sources struct {
	Trips                []TripSource      `json:"trips"`
	Standbys             []StandbySource   `json:"standbys"`
	HelperTasks          []HelperTask      `json:"helperTasks"`
	Trucks               []TruckSource     `json:"trucks"`
	Distances            []Distance        `json:"distances"`
	FuelRows             []Expense         `json:"fuelRows"`
	OtherExpenses        []Expense         `json:"otherExpenses"`
	Maintenance          []Maintenance     `json:"maintenance"`
	Renewals             []Renewal         `json:"renewals"`
	Rates                []Rate            `json:"rates"`
	FixedCosts           []FixedCost       `json:"fixedCosts"`
	PlanBasisCustomerIDs []uuid.UUID       `json:"planBasisCustomerIds"`
	HubLabels            map[string]string `json:"hubLabels"`
}

// MonthRange is the [start, end) instants of the Bangkok months from..to (yyyy-MM, both included).
func MonthRange(from, to string) (time.Time, time.Time, error) {
	var ck checker
	f := ck.month("from", from, true)
	t := ck.month("to", to, true)
	if err := ck.err(); err != nil {
		return time.Time{}, time.Time{}, err
	}
	start, _ := clock.MidnightFromDateString(*f + "-01")
	last, _ := clock.MidnightFromDateString(*t + "-01")
	end := last.AddDate(0, 1, 0)
	months := (end.Year()-start.Year())*12 + int(end.Month()) - int(start.Month())
	if months < 1 || months > MaxSourceMonths {
		return time.Time{}, time.Time{}, httpx.ErrInvalidArgument(httpx.FieldViolation{Field: "to", Reason: "invalid",
			Params: map[string]any{"maxMonths": MaxSourceMonths}})
	}
	return start, end, nil
}

// Sources is GET /v1/pnl/sources?from=yyyy-MM&to=yyyy-MM (accounting:view_pnl): what main's fetchPnlRangeSources read,
// mapped onto the input shape of lib/pnlCompute.ts. Codes follow main: the price snapshot's lookup codes first, then
// the task's route (extractHubId / normalizeDestinationCode of the raw values, as on Firestore), then the trip's.
func (s *Service) Sources(ctx context.Context, p *authz.Principal, from, to string) (*Sources, error) {
	tenant, err := tenantOf(p)
	if err != nil {
		return nil, err
	}
	start, end, err := MonthRange(from, to)
	if err != nil {
		return nil, err
	}
	out := &Sources{HubLabels: map[string]string{}, PlanBasisCustomerIDs: []uuid.UUID{}}
	err = s.tx(ctx, p, func(q *pnldb.Queries) error {
		trips, err := q.SourceTrips(ctx, pnldb.SourceTripsParams{FromAt: start.Add(-tripBuffer), ToAt: end.Add(tripBuffer)})
		if err != nil {
			return err
		}
		standby, err := q.SourceStandby(ctx, pnldb.SourceStandbyParams{FromAt: ptr(start.Add(-standbyBuffer)), ToAt: ptr(end.Add(standbyBuffer))})
		if err != nil {
			return err
		}
		var taskIDs, tripIDs, partyIDs []uuid.UUID
		for _, t := range trips {
			tripIDs = append(tripIDs, t.ID)
			if t.TaskID != nil {
				taskIDs = append(taskIDs, *t.TaskID)
			}
			if t.PartyID != nil {
				partyIDs = append(partyIDs, *t.PartyID)
			}
		}
		for _, sb := range standby {
			if sb.TaskID != nil {
				taskIDs = append(taskIDs, *sb.TaskID)
			}
			if sb.PartyID != nil {
				partyIDs = append(partyIDs, *sb.PartyID)
			}
		}
		tasks, err := q.SourceTasks(ctx, pnldb.SourceTasksParams{FromAt: start.Add(-taskLookback), ToAt: end.Add(tripBuffer), TaskIds: nonNil(taskIDs)})
		if err != nil {
			return err
		}
		ids := make([]uuid.UUID, 0, len(tasks))
		for _, k := range tasks {
			ids = append(ids, k.ID)
		}
		stops, err := q.SourceTaskStops(ctx, ids)
		if err != nil {
			return err
		}
		breakdown, err := q.SourceStopBreakdown(ctx, nonNil(tripIDs))
		if err != nil {
			return err
		}
		parties, err := q.SourceParties(ctx, nonNil(partyIDs))
		if err != nil {
			return err
		}
		names := map[uuid.UUID]string{}
		for _, bp := range parties {
			names[bp.ID] = bp.Name
			if bp.BillingDateBasis == "plan" {
				out.PlanBasisCustomerIDs = append(out.PlanBasisCustomerIDs, bp.ID)
			}
		}
		routes := taskRoutes(tasks, stops)
		out.Trips = tripSources(trips, routes, breakdownCodes(breakdown), names)
		out.Standbys = standbySources(standby, routes, names)
		out.HelperTasks = make([]HelperTask, 0, len(tasks))
		for _, k := range tasks {
			out.HelperTasks = append(out.HelperTasks, HelperTask{ID: k.ID, DriverID: k.DriverID, HelperDriverIDs: helpers(k.HelperDriverID),
				CheckInAt: utc(k.CheckInAt), Date: k.PlanAt.UTC()})
		}
		if err := s.masters(ctx, q, tenant, out); err != nil {
			return err
		}
		expenses, err := q.SourceExpenses(ctx, pnldb.SourceExpensesParams{FromAt: start.Add(-fuelLookback), ToAt: end})
		if err != nil {
			return err
		}
		out.FuelRows, out.OtherExpenses = []Expense{}, []Expense{}
		for _, e := range expenses {
			x := Expense{ID: e.ID, TruckID: e.TruckID, Plate: e.TruckLicensePlateSnapshot, Date: e.ExpenseAt.UTC(), Amount: e.AmountThb,
				Status: e.Status}
			if e.ExpenseType == "fuel" {
				x.VolumeLiters, x.Odometer = e.VolumeLiters, e.OdometerKm
				out.FuelRows = append(out.FuelRows, x)
			} else {
				x.Category = e.Category
				out.OtherExpenses = append(out.OtherExpenses, x)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// masters reads the tables main read whole: trucks, distances, hubs, maintenance, the renewal ledger and the settings.
func (s *Service) masters(ctx context.Context, q *pnldb.Queries, tenant uuid.UUID, out *Sources) error {
	trucks, err := q.SourceTrucks(ctx)
	if err != nil {
		return err
	}
	out.Trucks = make([]TruckSource, 0, len(trucks))
	for _, t := range trucks {
		x := TruckSource{ID: t.ID, Plate: t.LicensePlate, OwnershipType: t.OwnershipType, TruckStatus: legacyTruckStatus(t.Status),
			InsurancePremium: t.InsurancePremiumThb, TaxExpense: t.TaxExpenseThb}
		if t.TenantID != tenant {
			x.SubcontractorID = ptr(t.TenantID)
		}
		out.Trucks = append(out.Trucks, x)
	}
	dist, err := q.SourceDistances(ctx)
	if err != nil {
		return err
	}
	out.Distances = make([]Distance, 0, len(dist))
	for _, d := range dist {
		table := "hub_soc"
		if d.Direction == "soc_to_hub" {
			table = "soc_hub"
		}
		out.Distances = append(out.Distances, Distance{Table: table, HubID: d.HubCode, SocID: d.SocKey, DistanceKm: d.DistanceKm})
	}
	hubs, err := q.SourceHubs(ctx)
	if err != nil {
		return err
	}
	for _, h := range hubs {
		code := strings.TrimSpace(h.Code)
		if code == "" {
			continue
		}
		label := hubLabel(code, h.NameTh, h.NameEn)
		out.HubLabels[strings.ToUpper(code)] = label
		if n := compute.NormalizeDestinationCode(code); n != "" {
			if _, ok := out.HubLabels[n]; !ok {
				out.HubLabels[n] = label
			}
		}
	}
	maint, err := q.SourceMaintenance(ctx)
	if err != nil {
		return err
	}
	out.Maintenance = make([]Maintenance, 0, len(maint))
	for _, m := range maint {
		x := Maintenance{ID: m.ID, TruckID: m.TruckID, Type: m.MaintenanceType, Status: m.Status, CheckOutAt: utc(m.CheckOutAt),
			StartDate: m.StartDate.Format(time.DateOnly), PaymentMethod: m.PaymentMethod, DriverSubmitted: m.DriverSubmitted,
			AmountThb: displayCost(m.TotalCostThb, m.CostLaborThb, m.CostPartsThb, m.InvoiceAmountThb)}
		if m.EndDate != nil {
			x.EndDate = ptr(m.EndDate.Format(time.DateOnly))
		}
		out.Maintenance = append(out.Maintenance, x)
	}
	ren, err := q.SourceRenewals(ctx)
	if err != nil {
		return err
	}
	out.Renewals = make([]Renewal, 0, len(ren))
	for _, r := range ren {
		if r.TruckID != nil {
			out.Renewals = append(out.Renewals, Renewal{ID: r.ID, TruckID: *r.TruckID, Type: r.TxType, Amount: r.AmountThb,
				Date: r.TxDate.Format(time.DateOnly)})
		}
	}
	rates, err := q.ListRates(ctx, tenant)
	if err != nil {
		return err
	}
	out.Rates = make([]Rate, 0, len(rates))
	for _, r := range rates {
		out.Rates = append(out.Rates, rateOf(r))
	}
	fixed, err := q.ListFixedCosts(ctx, tenant)
	if err != nil {
		return err
	}
	out.FixedCosts = make([]FixedCost, 0, len(fixed))
	for _, f := range fixed {
		out.FixedCosts = append(out.FixedCosts, fixedCostOf(f))
	}
	return nil
}

// taskRoutes is main's taskRoute per task: the origin (extractHubId of sourceHub) and either every stop of a
// multi-drop task (two or more stops) or its one destination (normalizeDestinationCode).
func taskRoutes(tasks []pnldb.SourceTasksRow, stops []pnldb.SourceTaskStopsRow) map[uuid.UUID]Route {
	byTask := map[uuid.UUID][]string{}
	for _, st := range stops {
		if c := compute.NormalizeDestinationCode(st.DestinationRaw); c != "" {
			byTask[st.TaskID] = append(byTask[st.TaskID], c)
		}
	}
	out := make(map[uuid.UUID]Route, len(tasks))
	for _, k := range tasks {
		r := Route{OriginCode: compute.ExtractHubID(k.SourceHubRaw), DestinationCodes: []string{}}
		if raw := byTask[k.ID]; k.IsMultiDelivery && len(raw) >= 2 {
			r.DestinationCodes = raw
		} else if c := compute.NormalizeDestinationCode(k.DestinationRaw); c != "" {
			r.DestinationCodes = []string{c}
		}
		out[k.ID] = r
	}
	return out
}

func breakdownCodes(rows []pnldb.SourceStopBreakdownRow) map[uuid.UUID][]string {
	out := map[uuid.UUID][]string{}
	for _, b := range rows {
		if c := compute.NormalizeDestinationCode(b.DestinationCode); c != "" {
			out[b.TripID] = append(out[b.TripID], c)
		}
	}
	return out
}

// tripSources is main's trip mapping: a multi-drop trip keeps every stop (the task's, else the price breakdown's for a
// trip without a task); a single trip takes the priced destination, else the task's, else its own.
func tripSources(rows []pnldb.SourceTripsRow, routes map[uuid.UUID]Route, breakdown map[uuid.UUID][]string, names map[uuid.UUID]string) []TripSource {
	out := make([]TripSource, 0, len(rows))
	for _, t := range rows {
		var route *Route
		if t.TaskID != nil {
			if r, ok := routes[*t.TaskID]; ok {
				route = &r
			}
		}
		x := TripSource{ID: t.ID, Status: t.Status, TruckID: t.TruckID, DriverID: t.DriverID, DriverName: t.DriverName,
			CustomerID: t.PartyID, RevenueThb: t.EstimateThb, CheckInAt: utc(t.CheckInAt), DeliveredAt: utc(t.DeliveredAt),
			VehicleClass: firstText(t.TaskTruckType, t.VehicleClass), JobCategory: t.JobCategory, HasTask: route != nil,
			HelperDriverIDs: helpers(t.HelperDriverID), TaskDate: utc(t.PlanAt)}
		if x.TruckID == nil {
			x.TruckID = t.TaskTruckID
		}
		if t.PartyID != nil {
			x.CustomerName = names[*t.PartyID]
		}
		bd := breakdown[t.ID]
		x.IsMultiDrop = (route != nil && len(route.DestinationCodes) >= 2) || (route == nil && len(bd) >= 2)
		switch {
		case x.IsMultiDrop && route != nil && len(route.DestinationCodes) >= 2:
			x.DestinationCodes = route.DestinationCodes
		case x.IsMultiDrop:
			x.DestinationCodes = bd
		default:
			var fromTask *string
			if route != nil && len(route.DestinationCodes) > 0 {
				fromTask = &route.DestinationCodes[0]
			}
			x.DestinationCodes = []string{}
			if c := firstText(t.LookupDestinationCode, fromTask, ptr(compute.NormalizeDestinationCode(deref(t.DestinationRaw)))); c != nil {
				x.DestinationCodes = []string{*c}
			}
		}
		var taskOrigin *string
		if route != nil && route.OriginCode != "" {
			taskOrigin = &route.OriginCode
		}
		if c := firstText(t.LookupHubCode, taskOrigin, ptr(compute.ExtractHubID(deref(t.OriginRaw)))); c != nil {
			x.OriginCode = *c
		}
		out = append(out, x)
	}
	return out
}

func standbySources(rows []pnldb.SourceStandbyRow, routes map[uuid.UUID]Route, names map[uuid.UUID]string) []StandbySource {
	out := make([]StandbySource, 0, len(rows))
	for _, s := range rows {
		x := StandbySource{ID: s.ID, Status: s.Status, TruckID: s.TruckID, DriverID: s.DriverID, DriverName: s.DriverName,
			CustomerID: s.PartyID, RevenueThb: s.BillingEstimateThb, StartedAt: utc(s.StartedAt), EndedAt: utc(s.EndedAt),
			CreatedAt: s.CreatedAt.UTC(), HelperDriverIDs: helpers(s.HelperDriverID), TaskCheckInAt: utc(s.CheckInAt), TaskDate: utc(s.PlanAt)}
		if x.TruckID == nil {
			x.TruckID = s.TaskTruckID
		}
		if s.PartyID != nil {
			x.CustomerName = names[*s.PartyID]
		}
		if s.TaskID != nil {
			if r, ok := routes[*s.TaskID]; ok {
				x.TaskRoute = &r
			}
		}
		out = append(out, x)
	}
	return out
}

// displayCost is maintenanceDisplayCost (features/maintenance/utils/maintenanceDisplayCost.ts): totalCost when > 0,
// else labour + parts when > 0, else the driver's receipt total when > 0, else 0.
func displayCost(total, labor, parts, invoice *float64) float64 {
	if v := deref(total); v > 0 {
		return v
	}
	if v := deref(labor) + deref(parts); v > 0 {
		return v
	}
	if v := deref(invoice); v > 0 {
		return v
	}
	return 0
}

// hubLabel is primaryHubLabelFromFirestoreData: the Thai name, else the English one, else the code.
func hubLabel(code, th string, en *string) string {
	for _, v := range []string{strings.TrimSpace(th), strings.TrimSpace(deref(en))} {
		if v != "" && v != code {
			return v
		}
	}
	return code
}

// legacyTruckStatus is the truck status in the spelling lib/pnlCompute.ts compares (insurance-claim).
func legacyTruckStatus(s string) string {
	if s == insuranceClaimS {
		return "insurance-claim"
	}
	return s
}

func helpers(id *uuid.UUID) []uuid.UUID {
	if id == nil {
		return []uuid.UUID{}
	}
	return []uuid.UUID{*id}
}

func firstText(vs ...*string) *string {
	for _, v := range vs {
		if v != nil && strings.TrimSpace(*v) != "" {
			return v
		}
	}
	return nil
}

func deref[T any](v *T) T {
	var zero T
	if v == nil {
		return zero
	}
	return *v
}

func nonNil(ids []uuid.UUID) []uuid.UUID {
	if ids == nil {
		return []uuid.UUID{}
	}
	return ids
}
