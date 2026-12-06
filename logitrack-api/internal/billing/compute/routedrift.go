package compute

import "slices"

// PricedRoute is the route PriceTrip would freeze for a task today: Origin as lookup_hub_code and every
// lookup_destination_code it may price a single trip on — the code form first, then the Thai display name it retries
// with for parties whose rate cards are keyed by name (predictPricedRoute, web:lib/billingRouteDrift.ts).
type PricedRoute struct {
	Origin       string
	Destinations []string
}

// PredictPricedRoute resolves a task's raw source hub and destination exactly as PriceTrip does (name -> code, then
// ExtractHubID / NormalizeDestinationCode, then the CodeToName retry), so a comparison with the stored snapshot never
// flags a route the pricer would freeze unchanged.
func PredictPricedRoute(sourceHub, destination string, hubs HubMaps) PricedRoute {
	out := PricedRoute{Origin: ExtractHubID(hubs.ResolveNameToCode(sourceHub))}
	resolved := hubs.ResolveNameToCode(destination)
	add := func(v string) {
		if code := NormalizeDestinationCode(v); code != "" && !slices.Contains(out.Destinations, code) {
			out.Destinations = append(out.Destinations, code)
		}
	}
	add(resolved)
	if destination != "" {
		alt, found := hubs.CodeToName(trim(resolved))
		if !found {
			alt, found = hubs.CodeToName(trim(destination))
		}
		if found && alt != resolved {
			add(alt)
		}
	}
	return out
}

// RouteDrift says which end of a priced route moved since it was priced (billingRouteDrift,
// web:lib/billingRouteDrift.ts).
type RouteDrift struct {
	Origin, Destination bool
}

// DetectRouteDrift compares the route stored with a price (lookup_hub_code, lookup_destination_code) with the route
// the task would be priced on now; ok is false when nothing is known to differ.
//
//   - A side blank on either end is unknown, never drift: a legacy snapshot without a route, a trip without a task.
//   - A multi-drop price takes its destinations from the delivered stops, not the task, so only its origin compares
//     (destinationComparable false).
//   - Known blind spot: NormalizeDestinationCode cuts at the first dash, so "SPK-GW" and "SPK-BN" both freeze as
//     "SPK" and a move between them cannot be seen.
func DetectRouteDrift(pricedHub, pricedDestination string, task PricedRoute, destinationComparable bool) (RouteDrift, bool) {
	var d RouteDrift
	priced, now := ExtractHubID(pricedHub), ExtractHubID(task.Origin)
	d.Origin = priced != "" && now != "" && priced != now
	if destinationComparable {
		var now []string
		for _, v := range task.Destinations {
			if code := NormalizeDestinationCode(v); code != "" {
				now = append(now, code)
			}
		}
		dest := NormalizeDestinationCode(pricedDestination)
		d.Destination = dest != "" && len(now) > 0 && !slices.Contains(now, dest)
	}
	return d, d.Origin || d.Destination
}
