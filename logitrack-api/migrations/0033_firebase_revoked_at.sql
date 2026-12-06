-- Firebase ID tokens carry auth_time rather than Go's auth_version: keep the last admin/disable
-- revoke-all cutoff even when the user had no Go sessions, or a disabled user is enabled again.
-- +goose Up
ALTER TABLE users ADD COLUMN firebase_revoked_at timestamptz;

-- +goose Down
ALTER TABLE users DROP COLUMN firebase_revoked_at;
