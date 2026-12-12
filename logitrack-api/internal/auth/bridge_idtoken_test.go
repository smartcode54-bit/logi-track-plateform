package auth

import (
	"testing"
	"time"

	"github.com/smartcode54-bit/logi-track-plateform/logitrack-api/internal/auth/authdb"
)

func TestFirebaseTokenRevocationCutoff(t *testing.T) {
	cutoff := time.Unix(100, 900_000_000)
	for _, tc := range []struct {
		name     string
		user     authdb.GetBridgeUserRow
		authTime int64
		want     bool
	}{
		{name: "no cutoff", authTime: 99},
		{name: "password change", user: authdb.GetBridgeUserRow{PasswordChangedAt: &cutoff}, authTime: 99, want: true},
		{name: "revoke all", user: authdb.GetBridgeUserRow{FirebaseRevokedAt: &cutoff}, authTime: 99, want: true},
		{name: "same second", user: authdb.GetBridgeUserRow{FirebaseRevokedAt: &cutoff}, authTime: 100},
		{name: "fresh sign in", user: authdb.GetBridgeUserRow{FirebaseRevokedAt: &cutoff}, authTime: 101},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := firebaseTokenRevoked(tc.authTime, tc.user); got != tc.want {
				t.Fatalf("firebaseTokenRevoked(%d) = %v, want %v", tc.authTime, got, tc.want)
			}
		})
	}
}
