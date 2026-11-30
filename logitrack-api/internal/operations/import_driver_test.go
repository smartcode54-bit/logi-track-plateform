package operations

import (
	"testing"

	"github.com/google/uuid"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/operations/operationsdb"
)

// The cases of main's lib/driverMatch.test.ts (77ac3300), over Go's candidates: the import loads only active drivers
// (ImportDriverCandidates), so an inactive one is simply not a candidate.
func TestNormalizePhone(t *testing.T) {
	for in, want := range map[string]string{
		"081-469-6727":    "0814696727",
		"+66 81 469 6727": "0814696727",
		"814696727":       "0814696727", // an Excel number cell: the leading zero is lost
		"66814696727":     "0814696727",
		"๐๘๑":             "", // JavaScript's \D drops the Thai digits
		"-":               "",
		"":                "",
	} {
		if got := normalizePhone(in); got != want {
			t.Errorf("normalizePhone(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalizeName(t *testing.T) {
	for in, want := range map[string]string{
		"  สมคิด   โชคลาภดี ":        "สมคิด โชคลาภดี",
		"Somchai 　Jaidee": "somchai jaidee", // NBSP and the ideographic space are JavaScript whitespace
		"\t":                        "",
	} {
		if got := normalizeName(in); got != want {
			t.Errorf("normalizeName(%q) = %q, want %q", in, got, want)
		}
	}
}

func candidate(name, first, last, mobile string) importDriver {
	var th *string
	if name != "" {
		th = &name
	}
	return newImportDriver(operationsdb.ImportDriverCandidatesRow{ID: uuid.New(), FullNameTh: th, FirstName: first,
		LastName: last, Mobile: mobile})
}

func TestMatchImportDriver(t *testing.T) {
	drivers := []importDriver{
		candidate("ทิวา พันธนา", "", "", "081-469-6727"),
		candidate("สมคิด โชคลาภดี", "", "", "0899999999"),
		candidate("ดุษฎี เรือนเย็น", "", "", "0615034157"),
		candidate("", "Somchai", "Jaidee", "0822222222"),
	}
	check := func(name string, phone, cell string, want *importDriver, by, reason string) {
		t.Helper()
		d, gotBy, gotReason := matchImportDriver(drivers, phone, cell)
		if (d == nil) != (want == nil) || (d != nil && d.id != want.id) || gotBy != by || gotReason != reason {
			t.Errorf("%s: %v %q %q, want %v %q %q", name, d, gotBy, gotReason, want, by, reason)
		}
	}
	check("phone first", "0814696727", "ชื่อพิมพ์ผิด", &drivers[0], MatchByPhone, "")
	check("+66 phone", "+66 81 469 6727", "", &drivers[0], MatchByPhone, "")
	check("Thai name, extra spaces", "", "  สมคิด   โชคลาภดี ", &drivers[1], MatchByName, "")
	check("phone not on file: the name", "0800000000", "ดุษฎี เรือนเย็น", &drivers[2], MatchByName, "")
	check("latin name, any case", "", "somchai JAIDEE", &drivers[3], MatchByName, "")
	check("nobody", "0800000000", "ไม่มีชื่อนี้", nil, "", ReasonNotFound)
	check("names no driver", "", "  ", nil, "", "")
	check("a dash is no phone", "-", "", nil, "", "")

	shared := []importDriver{candidate("ก ข", "", "", "0812345678"), candidate("ค ง", "", "", "0812345678")}
	if d, _, reason := matchImportDriver(shared, "0812345678", ""); d != nil || reason != ReasonAmbiguous {
		t.Errorf("a shared phone without a name: %v %q", d, reason)
	}
	if d, by, _ := matchImportDriver(shared, "0812345678", "ค ง"); d == nil || d.id != shared[1].id || by != MatchByPhone {
		t.Errorf("a shared phone narrowed by the name: %v %q", d, by)
	}
	if d, _, reason := matchImportDriver(shared, "0812345678", "จ ฉ"); d != nil || reason != ReasonAmbiguous {
		t.Errorf("a shared phone the name does not narrow: %v %q", d, reason)
	}
	twins := []importDriver{candidate("สมชาย", "", "", ""), candidate("สมชาย", "", "", "")}
	if d, _, reason := matchImportDriver(twins, "", "สมชาย"); d != nil || reason != ReasonAmbiguous {
		t.Errorf("twins: %v %q", d, reason)
	}
	// A driver without a phone on file never matches a phone cell (the empty key matches nothing).
	if d, _, reason := matchImportDriver(twins, "0811111111", ""); d != nil || reason != ReasonNotFound {
		t.Errorf("no phone on file: %v %q", d, reason)
	}
}

// The answer's name is full_name_th, else the latin name; both are match keys.
func TestNewImportDriver(t *testing.T) {
	d := candidate("ทิวา พันธนา", "Tiwa", "Pantana", "0814696727")
	if d.name != "ทิวา พันธนา" || len(d.names) != 2 || d.names[1] != "tiwa pantana" || d.phone != "0814696727" {
		t.Errorf("%+v", d)
	}
	if d := candidate("", "Somchai", "", ""); d.name != "Somchai" || len(d.names) != 1 {
		t.Errorf("%+v", d)
	}
}

// A refusal is reported on the cell the row gave: driverPhone when it has a phone, else driverName.
func TestAssignDriver(t *testing.T) {
	drivers := []importDriver{candidate("ทิวา พันธนา", "", "", "0814696727")}
	party := uuid.NewString()
	row := func(cells string) importRow {
		return parseImportRow(1, FirstMile, []byte(`{"date":"2026-10-12","sourceHub":"A","destination":"B","billingPartyId":"`+
			party+`"`+cells+`}`))
	}
	r := row(`,"driverPhone":"081-469-6727","driverName":"x"`)
	if bad := r.assignDriver(drivers); len(bad) != 0 || r.in.driverID == nil || *r.in.driverID != drivers[0].id ||
		!r.in.has("driverId") || r.driver == nil || r.driver.By != MatchByPhone || r.driver.Name != "ทิวา พันธนา" {
		t.Fatalf("matched: %v %+v", bad, r.driver)
	}
	r = row(`,"driverPhone":"0800000000"`)
	if bad := r.assignDriver(drivers); len(bad) != 1 || bad[0].Field+" "+bad[0].Reason != "driverPhone not_found" || r.in.driverID != nil {
		t.Fatalf("unknown phone: %v", bad)
	}
	r = row(`,"driverName":"ไม่มี"`)
	if bad := r.assignDriver(drivers); len(bad) != 1 || bad[0].Field+" "+bad[0].Reason != "driverName not_found" {
		t.Fatalf("unknown name: %v", bad)
	}
	r = row(``)
	if bad := r.assignDriver(drivers); len(bad) != 0 || r.in.driverID != nil || r.driver != nil || r.namesDriver() {
		t.Fatalf("no driver cells: %v", bad)
	}
}
