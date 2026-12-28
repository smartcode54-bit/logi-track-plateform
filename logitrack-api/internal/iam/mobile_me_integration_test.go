//go:build integration

package iam_test

import (
	"net/http"
	"testing"
)

// T55 (R42, Appendix B §B.2.21): the driver app reaches its sessions and push devices through /v1/mobile/me/sessions
// and /v1/mobile/me/devices on the public listener, served by the handlers of /v1/me/*. A revoked session is refused
// on its next request, which is what sends the app back to its login screen.
func TestMobileMeSessionsAndDevices(t *testing.T) {
	_, _, w := newShimWorld(t, shimWorldOpts{})
	const email = "mobile.me.driver@example.test"
	w.shimDriver(email, "fbMobileMeDriver0000000000001", "0812345678")

	mobileLogin := func(installID string) string {
		t.Helper()
		r := shimRequest(t, w.public+"/v1/auth/login", http.MethodPost, "", map[string]any{
			"email": email, "password": pw, "platform": "android", "installId": installID, "appVersion": "4.0.0"})
		expect(t, r, http.StatusOK, "")
		return r.data().(map[string]any)["accessToken"].(string)
	}
	call := func(method, path, bearer string, body any) resp {
		t.Helper()
		return shimRequest(t, w.public+"/v1/mobile"+path, method, bearer, body)
	}

	phone := mobileLogin("install-phone")
	tablet := mobileLogin("install-tablet")

	// Sessions: both installs are listed, the caller's own marked current.
	r := call(http.MethodGet, "/me/sessions", phone, nil)
	expect(t, r, http.StatusOK, "")
	list := r.data().([]any)
	if len(list) != 2 {
		t.Fatalf("want 2 live sessions, got %d: %s", len(list), r.raw)
	}
	var tabletSID string
	for _, it := range list {
		s := it.(map[string]any)
		switch s["installId"] {
		case "install-phone":
			if s["current"] != true {
				t.Fatalf("the phone's own session is not current: %v", s)
			}
		case "install-tablet":
			tabletSID = s["id"].(string)
		}
	}
	if tabletSID == "" {
		t.Fatalf("tablet session missing: %s", r.raw)
	}

	// Devices: a session registers its own install only.
	device := map[string]any{"installId": "install-phone", "token": "fcm-token-phone-0001", "platform": "android", "appFlavor": "prod"}
	expect(t, call(http.MethodPut, "/me/devices", phone, device), http.StatusNoContent, "")
	if n := w.count(`SELECT count(*) FROM device_tokens WHERE install_id = 'install-phone' AND token = 'fcm-token-phone-0001'`); n != 1 {
		t.Fatalf("device_tokens rows = %d, want 1", n)
	}
	other := map[string]any{"installId": "install-tablet", "token": "fcm-token-tablet-0001", "platform": "android"}
	expect(t, call(http.MethodPut, "/me/devices", phone, other), http.StatusUnprocessableEntity, "")
	expect(t, call(http.MethodDelete, "/me/devices/install-phone", phone, nil), http.StatusNoContent, "")
	if n := w.count(`SELECT count(*) FROM device_tokens WHERE install_id = 'install-phone'`); n != 0 {
		t.Fatalf("device_tokens rows after delete = %d, want 0", n)
	}

	// Revoking the tablet's session from the phone: the tablet's next request is 401, the phone keeps working.
	expect(t, call(http.MethodDelete, "/me/sessions/"+tabletSID, phone, nil), http.StatusNoContent, "")
	expect(t, call(http.MethodGet, "/me/sessions", tablet, nil), http.StatusUnauthorized, "")
	expect(t, call(http.MethodGet, "/me/sessions", phone, nil), http.StatusOK, "")

	// No token, no identity; the shim's GET /v1/mobile/me keeps its own guard (no user-token middleware on /me).
	expect(t, call(http.MethodGet, "/me/sessions", "", nil), http.StatusUnauthorized, "")
	expect(t, call(http.MethodGet, "/me", phone, nil), http.StatusOK, "")
}
