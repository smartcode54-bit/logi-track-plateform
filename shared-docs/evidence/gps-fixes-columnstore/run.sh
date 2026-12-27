#!/usr/bin/env bash
# Disposable TimescaleDB lab for spec mv-go/gps-fixes-columnstore. Only Docker is needed; no network, no real data.
set -euo pipefail
cd "$(dirname "$0")"
image=${GPS_LAB_IMAGE:-timescale/timescaledb-ha:pg18}
docker image inspect "$image" --format 'image {{.Id}} {{.Architecture}}'
cid=$(docker run --pull=never --rm --detach --network none --memory 2g --cpus 2 \
  -e POSTGRES_DB=lab -e POSTGRES_HOST_AUTH_METHOD=trust -e TIMESCALEDB_TELEMETRY=off "$image" \
  postgres -c shared_buffers=128MB -c shared_preload_libraries=timescaledb -c timescaledb.telemetry_level=off)
trap 'docker stop -t 5 "$cid" >/dev/null' EXIT
for _ in {1..90}; do docker exec "$cid" pg_isready -h 127.0.0.1 -U postgres -d lab >/dev/null 2>&1 && break; sleep 1; done
for f in rls layouts gate; do
  echo "=== $f.sql"
  docker exec "$cid" psql -X -U postgres -qc "CREATE DATABASE $f"
  docker exec -i "$cid" psql -X -U postgres -d "$f" -P pager=off < "$f.sql"
done
