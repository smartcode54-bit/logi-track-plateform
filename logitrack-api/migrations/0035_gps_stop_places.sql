-- One nearest hub per stop, as the requesting principal. Match the map's
-- 6,371,000 m sphere and break ties in the order of the original hub list.
-- +goose Up
-- Plain PostgreSQL (including CI). Reject by latitude before evaluating the
-- haversine. Longitude wraps at the antimeridian.
-- +goose StatementBegin
CREATE FUNCTION gps_nearest_hub(lat float8, lng float8, radius_m float8) RETURNS uuid
LANGUAGE sql STABLE STRICT PARALLEL SAFE AS $$
  SELECT id FROM (
    SELECT id, source_id,
           sin(radians(latitude - lat)/2)^2 +
           cos(radians(lat))*cos(radians(latitude))*sin(radians(longitude - lng)/2)^2 AS hav
      FROM public.hubs
     WHERE latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
       AND (latitude <> 0 OR longitude <> 0)
       AND abs(latitude - lat) <= degrees(radius_m / 6371000)
  ) h
  WHERE hav <= sin(radius_m / 12742000)^2
  ORDER BY hav, source_id, id LIMIT 1
$$;
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension e JOIN pg_namespace n ON e.extnamespace = n.oid
              WHERE e.extname = 'postgis' AND n.nspname = 'postgis') THEN
    CREATE INDEX hubs_gps_geog ON hubs USING gist
      ((postgis.ST_SetSRID(postgis.ST_MakePoint(longitude, latitude), 4326)::postgis.geography))
      WHERE latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
        AND (latitude <> 0 OR longitude <> 0);
    -- Under forced RLS a distance predicate alone can scan the entire table.
    -- Use the geography KNN index first, then check the radius on the nearest ties.
    CREATE OR REPLACE FUNCTION gps_nearest_hub(lat float8, lng float8, radius_m float8) RETURNS uuid
    LANGUAGE sql STABLE STRICT PARALLEL SAFE AS $fn$
      SELECT id FROM (
        SELECT id, source_id, latitude, longitude
          FROM public.hubs
         WHERE latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180
           AND (latitude <> 0 OR longitude <> 0)
         ORDER BY postgis.ST_SetSRID(postgis.ST_MakePoint(longitude, latitude), 4326)::postgis.geography
                  OPERATOR(postgis.<->) postgis.ST_SetSRID(postgis.ST_MakePoint(lng, lat), 4326)::postgis.geography
         FETCH FIRST 1 ROW WITH TIES
      ) h
      WHERE postgis.ST_DistanceSphere(postgis.ST_SetSRID(postgis.ST_MakePoint(longitude, latitude), 4326),
                                      postgis.ST_SetSRID(postgis.ST_MakePoint(lng, lat), 4326), 6371000) <= radius_m
      ORDER BY source_id, id LIMIT 1
    $fn$;
  END IF;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION gps_nearest_hub(float8, float8, float8) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gps_nearest_hub(float8, float8, float8) TO logitrack_app;

-- +goose Down
DROP FUNCTION gps_nearest_hub(float8, float8, float8);
DROP INDEX IF EXISTS hubs_gps_geog;
