package compute_test

import (
	"reflect"
	"testing"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/billing/compute"
)

// The cases of web:lib/billingRouteDrift.test.ts (main 0d7492a2), on the Go pricer's own resolution.

func TestDetectRouteDrift(t *testing.T) {
	route := func(origin string, dests ...string) compute.PricedRoute {
		return compute.PricedRoute{Origin: origin, Destinations: dests}
	}
	cases := []struct {
		name           string
		hub, dest      string
		task           compute.PricedRoute
		destComparable bool
		want           compute.RouteDrift
		wantOK         bool
	}{
		{"matches", "SPK-GW", "SPK890103", route("SPK-GW", "SPK890103"), true, compute.RouteDrift{}, false},
		{"destination edited", "SPK-GW", "SPK890103", route("SPK-GW", "SPK890174"), true, compute.RouteDrift{Destination: true}, true},
		{"origin edited", "SPK-GW", "SPK890103", route("SPK-BN", "SPK890103"), true, compute.RouteDrift{Origin: true}, true},
		{"both edited", "SPK-GW", "SPK890103", route("SPK-BN", "SPK890174"), true, compute.RouteDrift{Origin: true, Destination: true}, true},
		{"spelling the lookup ignores", "SPK-GW", "SPK890103", route("spk-gw - J&T EXPRESS บางปู", "SPK890103-ลาดกระบัง26"), true, compute.RouteDrift{}, false},
		{"SOC variants fold", "SPK-GW", "SOCE", route("SPK-GW", "SOCE-BANGNA"), true, compute.RouteDrift{}, false},
		{"any key the pricer may use", "SPK-GW", "คลัง", route("SPK-GW", "HUB01", "คลัง"), true, compute.RouteDrift{}, false},
		{"no snapshot route", "", "", route("SPK-GW", "SPK890103"), true, compute.RouteDrift{}, false},
		{"no task route", "SPK-GW", "SPK890103", route(""), true, compute.RouteDrift{}, false},
		{"blank values", "   ", "SPK890103", route("SPK-BN", ""), true, compute.RouteDrift{}, false},
		{"multi-drop: destination not compared", "SPK-GW", "SPK890174", route("SPK-GW", "SPK890103"), false, compute.RouteDrift{}, false},
		{"multi-drop: origin compared", "SPK-GW", "", route("SPK-BN"), false, compute.RouteDrift{Origin: true}, true},
		// The known blind spot (NormalizeDestinationCode cuts at "-"): change with the pricer if the snapshot ever
		// keeps the full code.
		{"dashed codes freeze alike", "SOCE", "SPK", route("SOCE", compute.NormalizeDestinationCode("SPK-BN")), true, compute.RouteDrift{}, false},
	}
	for _, c := range cases {
		got, ok := compute.DetectRouteDrift(c.hub, c.dest, c.task, c.destComparable)
		if got != c.want || ok != c.wantOK {
			t.Errorf("%s: DetectRouteDrift = %+v, %v; want %+v, %v", c.name, got, ok, c.want, c.wantOK)
		}
	}
}

func TestPredictPricedRoute(t *testing.T) {
	hubs := compute.NewHubMaps([]compute.Hub{
		{Code: "SPK-GW", NameTH: "J&T EXPRESS บางปู"},
		{Code: "HUB01", NameTH: "คลัง-บางนา"},
		{Code: "SPK890174", NameTH: "ห้วยขวาง10"},
		{Code: "OLD01", NameTH: "คลังซ้ำ"},
		{Code: "NEW01", NameTH: "คลังซ้ำ"},
	})
	cases := []struct {
		name, src, dest string
		want            compute.PricedRoute
	}{
		{"names resolve to codes", "J&T EXPRESS บางปู", "ห้วยขวาง10", compute.PricedRoute{Origin: "SPK-GW", Destinations: []string{"SPK890174", "ห้วยขวาง10"}}},
		{"Thai-name retry key, cut as the pricer cuts", "SPK-GW", "HUB01", compute.PricedRoute{Origin: "SPK-GW", Destinations: []string{"HUB01", "คลัง"}}},
		{"unknown values pass through", "SOCE (บัวโรย)", "SPK890103", compute.PricedRoute{Origin: "SOCE (บัวโรย)", Destinations: []string{"SPK890103"}}},
		{"first hub wins a duplicate name", "คลังซ้ำ", "", compute.PricedRoute{Origin: "OLD01", Destinations: nil}},
		{"no route", "", "", compute.PricedRoute{}},
	}
	for _, c := range cases {
		if got := compute.PredictPricedRoute(c.src, c.dest, hubs); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: PredictPricedRoute(%q, %q) = %+v; want %+v", c.name, c.src, c.dest, got, c.want)
		}
	}
	// A trip priced through the Thai-name retry is not drift.
	if _, ok := compute.DetectRouteDrift("SPK-GW", "คลัง", compute.PredictPricedRoute("SPK-GW", "HUB01", hubs), true); ok {
		t.Error("a price on the Thai-name retry key is flagged as drift")
	}
}

// The prediction is what PriceLeg stores: price a task through PriceTrip and the stored lookup codes never drift
// from PredictPricedRoute of the same task.
func TestPredictPricedRouteMatchesPriceTrip(t *testing.T) {
	hubs := compute.NewHubMaps([]compute.Hub{{Code: "SPK-GW", NameTH: "J&T EXPRESS บางปู"}, {Code: "HUB01", NameTH: "คลัง-บางนา"}})
	for _, tc := range []struct{ src, dest, rateDest string }{
		{"J&T EXPRESS บางปู", "HUB01", "HUB01"},
		{"SPK-GW", "HUB01", "คลัง"}, // the card is keyed by the Thai name: priced on the retry
	} {
		in := baseTrip()
		in.Task.SourceHub, in.Task.Destination = tc.src, tc.dest
		rates := []compute.RateEntry{card("r", "SPK-GW", tc.rateDest, "4WJ", 1000, aug2026, compute.Primary)}
		res := mustPrice(t, in, compute.Tables{Hubs: hubs, Rates: rates})
		if res.Price == nil {
			t.Fatalf("%+v: unpriced (%s)", tc, res.Reason)
		}
		if d, ok := compute.DetectRouteDrift(res.Price.LookupHubCode, res.Price.LookupDestinationCode,
			compute.PredictPricedRoute(tc.src, tc.dest, hubs), true); ok {
			t.Errorf("%+v: priced %s -> %s but flagged %+v", tc, res.Price.LookupHubCode, res.Price.LookupDestinationCode, d)
		}
	}
}
