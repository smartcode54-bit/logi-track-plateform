package operations

import (
	"context"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/operations/operationsdb"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/tenancy"
)

// The driver of an import row (POST /v1/tasks/import, Appendix B §B.2.11): the sheet's Driver Phone and Driver Name
// cells, matched on the server to a driver as main's Job Assign import matches them (lib/driverMatch.ts
// matchImportDriver, main 77ac3300). The mobile app lists a driver's tasks by the task's driver only, so a task that only
// carried the typed name would never reach the driver. The phone goes first (it is one person's and survives the
// spelling of a name), then the name; only active drivers count; a match must be unique: two candidates refuse the row,
// never a guess.

// How a row's driver was found (created[].driver.by).
const (
	MatchByPhone = "phone"
	MatchByName  = "name"
)

// ImportedDriver is the driver a row matched (created[].driver, on a dry run too).
type ImportedDriver struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	By   string    `json:"by"`
}

// importDriver is one candidate of the match: an active driver the caller may assign.
type importDriver struct {
	id    uuid.UUID
	name  string   // the answer's name: full_name_th, else first_name last_name
	phone string   // normalizePhone(mobile)
	names []string // normalizeName of full_name_th and of first_name last_name, blanks left out
}

// normalizePhone is normalizePhone of lib/driverMatch.ts: the ASCII digits only (JavaScript's \D drops the rest, Thai
// digits included), 66 + 9 digits read as 0 + 9 (+66 81 469 6727), and 9 digits without a leading zero gain one (a cell
// Excel turned into the number 814696727).
func normalizePhone(s string) string {
	d := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, s)
	if strings.HasPrefix(d, "66") && len(d) == 11 {
		d = "0" + d[2:]
	}
	if len(d) == 9 && !strings.HasPrefix(d, "0") {
		d = "0" + d
	}
	return d
}

// normalizeName is normalizeName of lib/driverMatch.ts: trimmed, inner runs of whitespace one space (JavaScript's \s:
// trimChars, NBSP and the Zs spaces included), lower case.
func normalizeName(s string) string {
	words := strings.FieldsFunc(s, func(r rune) bool { return strings.ContainsRune(trimChars, r) })
	return strings.ToLower(strings.Join(words, " "))
}

// newImportDriver is the candidate of one drivers row.
func newImportDriver(r operationsdb.ImportDriverCandidatesRow) importDriver {
	latin := strings.TrimSpace(strings.Join(slices.DeleteFunc([]string{r.FirstName, r.LastName},
		func(s string) bool { return normalizeName(s) == "" }), " "))
	d := importDriver{id: r.ID, name: latin, phone: normalizePhone(r.Mobile)}
	th := ""
	if r.FullNameTh != nil {
		th = *r.FullNameTh
		if normalizeName(th) != "" {
			d.name = strings.TrimSpace(th)
		}
	}
	for _, n := range []string{th, latin} {
		if k := normalizeName(n); k != "" {
			d.names = append(d.names, k)
		}
	}
	return d
}

// Reasons of a row whose driver cells match no single driver.
const (
	ReasonNotFound  = "not_found"
	ReasonAmbiguous = "ambiguous"
)

// matchImportDriver is matchImportDriver of lib/driverMatch.ts over the candidates (all active): a row that names no
// driver (both cells blank once normalised) matches nothing and is no refusal (d nil, reason ""); else the unique
// driver of the phone (a phone two drivers share is narrowed by the name, still not one: ambiguous), then of the name;
// none: not_found.
func matchImportDriver(drivers []importDriver, phoneCell, nameCell string) (d *importDriver, by, reason string) {
	phone, name := normalizePhone(phoneCell), normalizeName(nameCell)
	if phone == "" && name == "" {
		return nil, "", ""
	}
	named := func(c *importDriver) bool { return name != "" && slices.Contains(c.names, name) }
	if phone != "" {
		var byPhone []*importDriver
		for i := range drivers {
			if drivers[i].phone != "" && drivers[i].phone == phone {
				byPhone = append(byPhone, &drivers[i])
			}
		}
		switch {
		case len(byPhone) == 1:
			return byPhone[0], MatchByPhone, ""
		case len(byPhone) > 1: // a shared number (a company phone): the name decides, else refuse
			narrowed := slices.DeleteFunc(byPhone, func(c *importDriver) bool { return !named(c) })
			if len(narrowed) == 1 {
				return narrowed[0], MatchByPhone, ""
			}
			return nil, "", ReasonAmbiguous
		}
	}
	if name != "" {
		var byName []*importDriver
		for i := range drivers {
			if named(&drivers[i]) {
				byName = append(byName, &drivers[i])
			}
		}
		switch {
		case len(byName) == 1:
			return byName[0], MatchByName, ""
		case len(byName) > 1:
			return nil, "", ReasonAmbiguous
		}
	}
	return nil, "", ReasonNotFound
}

// importDrivers loads the candidates once per import, in the caller's transaction: the active drivers it reads (RLS)
// and may assign (writable: a driver of another tenant moves the task there, so one outside the caller's write reach
// would be refused by Stamp, and a candidate it may not assign would only make a match ambiguous), outside the
// quarantine tenant (Stamp reads a quarantined driver as absent). nil when no row names a driver: nothing is read.
func importDrivers(ctx context.Context, q *operationsdb.Queries, p *authz.Principal, rows []importRow) ([]importDriver, error) {
	if !slices.ContainsFunc(rows, func(r importRow) bool { return r.namesDriver() }) {
		return nil, nil
	}
	cands, err := q.ImportDriverCandidates(ctx)
	if err != nil {
		return nil, MapError(err)
	}
	quarantine := uuid.MustParse(tenancy.QuarantineTenantID)
	out := make([]importDriver, 0, len(cands))
	for _, c := range cands {
		if c.TenantID == quarantine || !writable(p, c.TenantID) {
			continue
		}
		out = append(out, newImportDriver(c))
	}
	return out, nil
}

// namesDriver reports whether the row's driver cells name a driver (a match is then required).
func (r importRow) namesDriver() bool {
	return normalizePhone(r.driverPhone) != "" || normalizeName(r.driverName) != ""
}

// driverField is the field a refusal of the row's driver is reported on: driverPhone when the row has a phone, else
// driverName.
func (r importRow) driverField() string {
	if normalizePhone(r.driverPhone) != "" {
		return "driverPhone"
	}
	return "driverName"
}

// assignDriver matches the row's driver cells and sets the row's driverId (the task is then created as POST /v1/tasks
// creates one with a driver). The refusal is the row's violation: driverPhone (driverName without a phone) not_found or
// ambiguous.
func (r *importRow) assignDriver(drivers []importDriver) []httpx.FieldViolation {
	d, by, reason := matchImportDriver(drivers, r.driverPhone, r.driverName)
	if reason != "" {
		return []httpx.FieldViolation{violation(r.driverField(), reason)}
	}
	if d == nil {
		return nil
	}
	id := d.id
	r.in.driverID = &id
	r.in.set["driverId"] = true
	r.driver = &ImportedDriver{ID: d.id, Name: d.name, By: by}
	return nil
}
