-- Fixed-width rolling windows, anchored at the caller's instant. Both backends
-- take the same arguments, so the query keeps its indexable created_at range.
-- +goose Up
-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb') THEN
    CREATE FUNCTION activity_bucket(width interval, ts timestamptz, origin timestamptz)
      RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
      RETURN public.time_bucket(width, ts, origin);
  ELSE
    CREATE FUNCTION activity_bucket(width interval, ts timestamptz, origin timestamptz)
      RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
      RETURN date_bin(width, ts, origin);
  END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
DROP FUNCTION activity_bucket(interval, timestamptz, timestamptz);
