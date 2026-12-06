package operations

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v3"
	"github.com/gofiber/fiber/v3/middleware/recover"
	"github.com/google/uuid"
	"github.com/rs/zerolog"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/authz"
	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/platform/httpx"
)

// Required fields must fail at the HTTP boundary before owner lookup or database access, including explicit null.
func TestDriverCoreRequiredFields(t *testing.T) {
	driver, tenant := uuid.New(), uuid.New()
	p := &authz.Principal{UserID: uuid.New(), TenantID: &tenant, TenantRole: authz.Driver, DriverID: &driver,
		Caps: authz.TenantDefaults(authz.Driver)}
	app := fiber.New(fiber.Config{ErrorHandler: httpx.ErrorHandler(zerolog.Nop())})
	app.Use(recover.New())
	auth := func(c fiber.Ctx) error {
		authz.SetPrincipal(c, p)
		return c.Next()
	}
	next := func(c fiber.Ctx) error { return c.Next() }
	DriverRoutes(&Service{pgOwned: true}, auth, next)(app.Group("/v1/mobile"))
	for _, route := range []struct {
		name, path string
		body       map[string]any
		fields     []string
	}{
		{"check-in", "/v1/mobile/tasks/" + uuid.NewString() + "/check-in", map[string]any{
			"truckId": uuid.NewString(), "checkInAt": "2026-10-11T03:00:00Z", "photoKey": "check-in",
			"appScreenshotKey": "screenshot"}, []string{"truckId", "checkInAt", "photoKey", "appScreenshotKey"}},
		{"loading", "/v1/mobile/trips", map[string]any{"tripNo": "ZXNULL1", "taskId": uuid.NewString()},
			[]string{"tripNo", "taskId"}},
		{"delivery", "/v1/mobile/trips/ZXNULL1/deliver", map[string]any{"deliveredAt": "2026-10-11T04:00:00Z"},
			[]string{"deliveredAt"}},
	} {
		for _, field := range route.fields {
			for _, missing := range []bool{false, true} {
				kind := "null"
				if missing {
					kind = "missing"
				}
				t.Run(route.name+"/"+field+"/"+kind, func(t *testing.T) {
					body := make(map[string]any, len(route.body))
					for k, v := range route.body {
						body[k] = v
					}
					body[field] = nil
					if missing {
						delete(body, field)
					}
					raw, err := json.Marshal(body)
					if err != nil {
						t.Fatal(err)
					}
					req := httptest.NewRequest(http.MethodPost, route.path, bytes.NewReader(raw))
					req.Header.Set("Content-Type", "application/json")
					res, err := app.Test(req)
					if err != nil {
						t.Fatal(err)
					}
					defer func() { _ = res.Body.Close() }()
					var got struct {
						Error struct {
							Code    string
							Details struct{ Fields []httpx.FieldViolation }
						}
					}
					if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
						t.Fatal(err)
					}
					fields := got.Error.Details.Fields
					if res.StatusCode != http.StatusUnprocessableEntity || got.Error.Code != "invalid_argument" ||
						len(fields) != 1 || fields[0].Field != field || fields[0].Reason != "required" {
						t.Fatalf("status %d error %+v, want 422 invalid_argument: %s required", res.StatusCode, got.Error, field)
					}
				})
			}
		}
	}
}
