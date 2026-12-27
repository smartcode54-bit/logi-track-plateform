# Staging VM kit: showkhun.co (pm2 + nginx)

Deploys the mv-go stack to the shared VM `showkhun.co` (Ubuntu 24.04), as the owner decided on 2026-10-10
(issue OPSVM; developer-spec.md §15.8, §17.4, §19 Q8; ADR 0029 notes):

| Host | Serves |
|---|---|
| `https://logi.showkhun.co` | the web (Next.js standalone + BFF, `127.0.0.1:3300`), and `/media/*` (local storage objects, the api's public listener `127.0.0.1:3302`, path unchanged) |
| `https://logi-api.showkhun.co` | the api's public listener only (`127.0.0.1:3302`): `/v1/mobile`, `/v1/auth`, `/public/v1`, `/evidence`, `/media`, `/healthz`; anything else is the Go 404 envelope |

Nothing proxies to the api's internal listener (`127.0.0.1:3301`); only the BFF calls it. TLS is the Cloudflare
origin certificate already on the VM (`/etc/ssl/certs/showkhun.co.pem`, `/etc/ssl/private/showkhun.co.key`, SAN
`*.showkhun.co`); DNS for both names is proxied by Cloudflare, and nginx restores the client address from
`CF-Connecting-IP` for Cloudflare's published ranges.

The VM is shared with other apps (plodpai, lawforwork, wordpress, n8n, gitlab, grafana, ...). The kit touches only
what is LogiTrack's: the `logitrack` user, `/opt/logitrack`, the `logitrack` database and the five R66 roles, the
containers `logitrack-redis` / `logitrack-rabbitmq` and their volumes, the vhosts `logi.showkhun.co` and
`logi-api.showkhun.co` with three `logitrack-*` nginx snippets, and the `pm2-logitrack` unit. It refuses to
overwrite a file it did not write and stops when another vhost already claims one of its host names.

The operator runs the commands below. After the owner completes the GitHub setup in section 4.1, the
authorized staging workflow may connect to the VM for later deploys. Preparing this workflow does not
authorize an agent to connect to the live VM.

## Platform support gate 1 deployment

Deploy the Go D1/D2 changes together with the web header removal and `/v1/platform/*` migration.
Replace every API replica before verifying retired-header refusal; old replicas still honor that header.
`SupportEntryEnabled` stays false until the complete Phase 1 acceptance gate passes.

For non-local `APP_ENV`, configure the same base64 `SUPPORT_CURSOR_KEY` on every replica (at least 32 decoded bytes).
When it is absent, the API derives its cursor signing key from `JWT_SIGNING_KEY_FILE`; all replicas must
then use the same signing-key file. A local-only ephemeral random fallback exists for development. Never
rely on that fallback outside local mode. A key change invalidates outstanding support-search cursors.

Import `../rabbitmq-definitions.json` into the broker as part of deployment. Its `lt.events` binding for
`tenant.support_admin_action` must route to `notify.email` before enabling D2 writes, so existing tenant
administrators receive the durable notifications. The notification contains action and record references,
never an API-key secret or a password.

From `logitrack-api/`, run `make gen-verify` and `make support-release-check` before release. CI also runs the release check
as a prerequisite of `make gen-check`. Run the integration suite and staging session-admission soak
in an environment permitted to start the required PostgreSQL, Redis and RabbitMQ test containers.

The gate 1 API-key revocation restriction is recorded in the [slice spec addendum](../../api/support-access-gate1.txt).

## What runs where

| Piece | Where | Notes |
|---|---|---|
| api | pm2 `logitrack-api`, internal `127.0.0.1:3301`, public `127.0.0.1:3302`, metrics `127.0.0.1:3303` | `APP_ENV=dev` |
| worker | pm2 `logitrack-worker`, metrics `127.0.0.1:3304` | |
| scheduler | pm2 `logitrack-scheduler`, metrics `127.0.0.1:3305` | |
| web | pm2 `logitrack-web`, `127.0.0.1:3300` | `node server.js` of the standalone build; `GO_API_INTERNAL_URL=http://127.0.0.1:3301` |
| PostgreSQL 18 | logitrack's own cluster `18/logitrack`, `127.0.0.1:5435`, database `logitrack`, TimescaleDB preloaded (see below) | roles `logitrack_app`, `_migrator`, `_etl`, `_readonly`, `_rls_definer` (cluster-wide, R66); `CONNECT` revoked from `PUBLIC` |
| Redis 7 | container `logitrack-redis`, `127.0.0.1:6381` | AOF, `noeviction`, `requirepass`; the server's Redis on 6379 belongs to other apps |
| RabbitMQ 4 | container `logitrack-rabbitmq`, `127.0.0.1:5674`, management `127.0.0.1:15674` | fixed hostname, quorum queues from `deploy/rabbitmq-definitions.json` |
| Files | `/opt/logitrack/shared/media` | `STORAGE_BACKEND=local` until S3-compatible settings arrive (§9.11) |
| pm2 | `/opt/node-v26.15.0` (the node of the other pm2 apps), `PM2_HOME=/home/logitrack/.pm2`, unit `pm2-logitrack` | `pm2-logrotate` for that user |

Tree on the VM:

```
/opt/logitrack/
  releases/<git-sha>/   bin/ (Go, linux/amd64), web/ (standalone), deploy/vm/ (this kit), REVISION
  current -> releases/<git-sha>
  shared/.env           0640 root:logitrack: every setting and secret (from env.vm.example)
  shared/secrets/       0750 root:logitrack: jwt-ed25519.pem (0640), and the optional firebase-sa.json, fcm-sa.json
  shared/media/         local storage objects (0750 logitrack)
  shared/logs/          pm2 logs (0750 logitrack, rotated by pm2-logrotate)
  shared/releases.log   releases that passed every check, oldest first
```

## Files of the kit

| File | Role |
|---|---|
| `kit.conf` | the user, the tree, the ports, the host names and the pinned images; sourced by the scripts, read by `ecosystem.config.cjs` |
| `env.vm.example` | names-only template of `shared/.env` (secrets blank; checked by `make env-check` against §16.1) |
| `env-names/<program>.txt` | the exact §16.1 names each program receives (checked by `make env-check`) |
| `provision.sh` | one-time, idempotent set-up as root (`--dry-run` prints the plan) |
| `deploy.sh` | build and ship from the operator's machine (`--dry-run`, `--rollback`, `--status`, `--provision`, `--kit`) |
| `rollout.sh` | the VM side of a deploy: migrate, first-deploy seed (or the `--reseed` top-up), switch, pm2, checks, rollback, pruning; `rollout.sh pm2 ...` |
| `run-app.sh` | starts a program with its names from `shared/.env`, read at exec time (also `release`, section 8) |
| `ecosystem.config.cjs` | the four pm2 apps and their per-process listener settings |
| `nginx/` | the two vhosts, the Cloudflare real-IP and proxy-header snippets, the access-log format |
| `pm2-logitrack.service` | the systemd unit of the user's pm2 daemon |
| `prod-sync.sh`, `logitrack-prod-sync.{service,timer,logrotate}` | the daily refresh of the production copy (section 10; `--dry-run`, `--no-commit`, `--reapply`) |

Secrets never leave the VM: `provision.sh` generates them there with `bin/vmenv` (`tools/vmenv`): the three role
passwords (inside the database URLs; PostgreSQL receives SCRAM verifiers on psql's stdin), the Redis and RabbitMQ
passwords, `LOCAL_MEDIA_SIGNING_KEY`, `API_KEY_PEPPER`, `BOOTSTRAP_ADMIN_PASSWORD`, `SEED_DEFAULT_PASSWORD`, and
the Ed25519 JWT key with `JWT_ACTIVE_KID` = its RFC 7638 thumbprint (as the api checks it). No script prints a
value or passes one on a command line; pm2 never holds one (`run-app.sh` reads the `.env` when a program
starts, and pm2 is always called with a clean environment), so neither `pm2 show` nor `pm2 save`'s dump carries
a secret. `deploy/vm/kit_test.go` runs the scripts against a temporary tree with stub commands and fails on any
generated value in their output or in a process argument.

The `.env`, `secrets/` and the key belong to root with group `logitrack`: the apps read them, but a process
running as `logitrack` cannot rewrite the settings or plant a file where `provision.sh` (root) writes one.

**Isolation between the programs is by environment only.** `run-app.sh` gives each program exactly its §16.1
names, which keeps the values out of pm2's list and dump and out of the other programs' environments. It is not a
security boundary: the four pm2 apps, migrate and seed all run as the one `logitrack` user, so each of them,
the Next.js web included, can read `shared/.env` (the `logitrack_etl` BYPASSRLS and `logitrack_migrator` URLs,
`BOOTSTRAP_ADMIN_PASSWORD`), the JWT signing key, and `/proc/<pid>/environ` of the others. A file-read or
code-execution bug in the web or the api therefore reaches every credential, which the compose deployment's
per-container split (§16.5 rules 2, 3 and 9, R66, R87) prevents. This is the single-user layout of the staging
VM (issue OPSVM) and a recorded deviation (developer-spec.md §15.8); the hardening that would close it (a
separate `logitrack-web` user with its own pm2 daemon and a names-only `web.env`, the migrator and ETL URLs in a
root-only file handed to migrate and seed per run) is listed for the owner on the OPSVM pull request.

## Operator prerequisites

- `ssh showkhun.co` logs in as root with a key (deploy.sh uses `BatchMode`; `--host` picks another ssh name).
- On the operator's machine: git, Go 1.27, Docker with buildx (linux/amd64 builds; on Apple silicon through the
  Docker Desktop or OrbStack emulation), curl. Run the scripts from a checkout of `mv-go`.
- The web's public build values in a gitignored file, e.g. `logitrack-api/deploy/vm/.env.web-build`
  (`.env.*` is gitignored there): the `NEXT_PUBLIC_*` names of `logitrack-web/Dockerfile`, today the
  optional `NEXT_PUBLIC_GOOGLE_OIDC_CLIENT_ID`, `NEXT_PUBLIC_SUPPORT_EMAIL` (the support address of
  `/app/support`, UI3C), `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` and `NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID` (GMAPS: the web
  maps' Google key, HTTP-referrer restricted to `https://logi.showkhun.co/*` and limited to Maps JavaScript API +
  Places API (New); without it every map shows "map unavailable"). These end up in the browser bundle, so only public values
  belong there; deploy.sh refuses any other name and never prints a value. TW7 removed the Firebase SDK from
  the web: a file written earlier may still hold the `NEXT_PUBLIC_FIREBASE_*` / `NEXT_PUBLIC_APP_CHECK_*`
  lines, which deploy.sh skips with a notice naming them (never passed to docker); delete them from the file.

### The PostgreSQL 18 cluster

logitrack has a cluster of its own, `18/logitrack` on `127.0.0.1:5435` (`kit_pg_addr` of kit.conf), with TimescaleDB
and PostGIS. The server's
default cluster on 5432 is PostgreSQL 19 and serves other apps; TimescaleDB 2.32 has no release for 19, and a
`shared_preload_libraries` change restarts only this cluster. A bare `psql` or `pg_dump` as postgres reaches 5432:
every command of this README names `--cluster 18/logitrack`, which also picks the PostgreSQL 18 client.
`provision.sh` creates the database and the roles in it, so the cluster comes first (once, as root):

```sh
# TimescaleDB's apt repository (packagecloud key 1005 FB68 604C E9B8 F687 9CF7 59F1 8EDF 47F2 4417)
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://packagecloud.io/timescale/timescaledb/gpgkey | gpg --dearmor -o /etc/apt/keyrings/timescaledb.gpg
echo "deb [signed-by=/etc/apt/keyrings/timescaledb.gpg] https://packagecloud.io/timescale/timescaledb/ubuntu/ noble main" \
  > /etc/apt/sources.list.d/timescaledb.list
apt-get update && apt-get install -y --no-install-recommends timescaledb-2-postgresql-18 postgresql-18-postgis-3
pg_createcluster 18 logitrack -p 5435 --encoding UTF8 --locale C.UTF-8 --start-conf auto
cat > /etc/postgresql/18/logitrack/conf.d/10-logitrack.conf <<'EOF'
listen_addresses = '127.0.0.1'
shared_preload_libraries = 'timescaledb'
timescaledb.telemetry_level = off
timescaledb.max_background_workers = 8
max_worker_processes = 16
timezone = 'Asia/Bangkok'
log_timezone = 'Asia/Bangkok'
EOF
systemctl start postgresql@18-logitrack
```

After provision creates the database, run this before the first migration or before upgrading an existing VM to 0034. Repeat it when recreating the database.

```sh
runuser -u postgres -- psql --cluster 18/logitrack -X -v ON_ERROR_STOP=1 -d logitrack \
  -c "CREATE EXTENSION IF NOT EXISTS timescaledb" \
  -c "CREATE SCHEMA IF NOT EXISTS postgis" -c "CREATE EXTENSION IF NOT EXISTS postgis SCHEMA postgis" \
  -c "GRANT USAGE ON SCHEMA postgis TO logitrack_app, logitrack_migrator, logitrack_etl, logitrack_readonly, logitrack_rls_definer"
```

Keep PostGIS in schema `postgis`. The seed reset truncates tables in `public`, which would include
`spatial_ref_sys` if PostGIS lived there.

#### Upgrading GPS history and activity charts (0034–0036)

On an existing installation, take a verified backup and schedule a maintenance window. Pause API and ETL
writers before running the new release's migrations. **0034 rewrites and exclusively locks `gps_tracks`**.
On TimescaleDB it also locks writes to `tenants`, `trucks` and `gps_devices`, and copies existing history into
daily chunks. Allow disk space for the rewrite, chunks, indexes and WAL. The old binaries use
`ON CONFLICT (track_key)` and cannot write to the hypertable. A binary-only rollback to a pre-0034
writer is unsafe. Keep a rollback build with the new conflict handling. Production uses a forward fix
or the backup recovery procedure, as goose rollback is disabled in production. For a staging reversal,
stop writers and roll the three migrations back to 0033 with the matching migration binary before
running the older writers. Rebuilding the ordinary table also takes an exclusive lock and additional disk.

Preflight on the existing 0033 database as the database administrator. Check the extension schemas
(`public` for TimescaleDB, `postgis` for PostGIS) and investigate any inconsistent batch keys at source
before upgrading. The migration refuses inconsistent times and never discards batches.

```sql
SELECT extname, extversion, extnamespace::regnamespace
FROM pg_extension WHERE extname IN ('timescaledb', 'postgis');
SELECT count(*) AS inconsistent_keys FROM gps_tracks
WHERE extract(epoch FROM first_at) <> split_part(track_key, '_', 2)::numeric;
```

0034 keeps one JSON array per upload in its original order. The unique key on a hypertable includes
`first_at`, checked against the batch key's Unix timestamp. Only the parent applies tenant policies.
Keep the `gps_chunks` schema private to the migrator and include it in full backups. No automatic
retention is enabled; 0038 below adds the compression job. Review chunk sizes and active
index memory against actual fleet volume before changing the daily interval.

0035 indexes valid hub coordinates with GiST for the history page's nearest-stop lookup.
0036 uses `time_bucket` for the Security Center's rolling hourly and daily counts. With plain PostgreSQL
the same migrations use a regular history table, haversine and `date_bin`. Detection happens at migration
time. Installing extensions later needs a follow-up migration to enable the corresponding paths.

After activation, verify the VM paths and that the application cannot read individual chunks directly.
The first query returns one row, the second a non-null index and false for direct access.

```sql
SELECT hypertable_name, num_chunks FROM timescaledb_information.hypertables
WHERE hypertable_schema = 'public' AND hypertable_name = 'gps_tracks';
SELECT to_regclass('public.hubs_gps_geog'), has_schema_privilege('logitrack_app', 'gps_chunks', 'USAGE');
```

#### One row per GPS fix, compressed (0038, ADR 0036)

0038 replaces `gps_tracks` with `gps_fixes` (one row per point): it locks `gps_tracks` against writes, copies every
point, checks the count and drops the batch table in one transaction. An old ingest waiting on the lock fails after
the commit and the tracker retries the request against the new release. With TimescaleDB the new table is a hypertable
in `gps_chunks` with the columnstore (`segmentby tenant_id, device_id, truck_id`) and a policy that compresses chunks
older than 3 days. The columnstore needs the Community license, which the packagecloud `timescaledb-2-postgresql-18`
package ships; with the Apache build the migration prints a notice and leaves the hypertable uncompressed.
`gps_fixes` has no RLS (TimescaleDB refuses a columnstore under row security): the application inserts only and reads
through `gps_truck_fixes()`, so neither role may read the table or `gps_chunks` directly.

Before the upgrade, as the database administrator:

```sql
SHOW timescaledb.license;  -- timescale
SELECT count(*) AS batches, sum(json_array_length(points)) AS points FROM gps_tracks;
```

After it: one hypertable with the columnstore, one compression job, no direct read for the application. After the
first job run, `chunk_columnstore_stats` shows the space per chunk.

```sql
SELECT hypertable_name, num_chunks, compression_enabled FROM timescaledb_information.hypertables
WHERE hypertable_name = 'gps_fixes';
SELECT job_id, schedule_interval, config FROM timescaledb_information.jobs WHERE hypertable_name = 'gps_fixes';
SELECT has_table_privilege('logitrack_app', 'gps_fixes', 'SELECT'), has_schema_privilege('logitrack_app', 'gps_chunks', 'USAGE');
SELECT chunk_name, before_compression_total_bytes, after_compression_total_bytes FROM chunk_columnstore_stats('gps_fixes');
```

`pg_dump` / `pg_restore` of compressed chunks follow the `timescaledb_pre_restore()` / `timescaledb_post_restore()`
steps of the backup section, as the other hypertables.

## 1. Provision (once; safe to repeat)

From the operator's machine, to see the plan without changing anything on the server:

```sh
logitrack-api/deploy/vm/deploy.sh --provision --plan     # uploads the kit to a temp dir, runs provision.sh --dry-run, removes it
```

Then for real:

```sh
logitrack-api/deploy/vm/deploy.sh --provision
```

Without ssh from this machine: `deploy.sh --kit /tmp/logitrack-kit`, copy that directory to the VM, and run
`bash /path/to/kit/deploy/vm/provision.sh --dry-run`, then without `--dry-run`, as root.

`provision.sh` does, each step only when needed:

1. preflight: root, PostgreSQL 18, docker, nginx with `sites-enabled`, `/opt/node-v26.15.0/bin/{node,pm2}`, the
   origin certificate and key;
2. the `logitrack` system user and `/opt/logitrack/{releases,shared/{secrets,media,logs}}`;
3. `/opt/logitrack/shared/.env` from `env.vm.example` (0640 root:logitrack) with every secret generated on the
   server, and the JWT key (0640 root:logitrack, only ever inside `shared/secrets/`); on a re-run every existing
   value is kept and only new template names are added;
4. database `logitrack`, `deploy/postgres-init/00-roles.sql` run inside it (the roles are cluster-wide; no other
   role or database is touched), the migrator as owner, `CONNECT` for the LogiTrack roles only, and the three
   LOGIN passwords as SCRAM verifiers;
5. `logitrack-redis` (redis 7.4.11, pinned by digest) and `logitrack-rabbitmq` (rabbitmq 4.3.6 management, pinned
   by digest) with `--restart unless-stopped` and named volumes, then the RabbitMQ definitions through the
   management API (credentials on curl's stdin);
6. the nginx files, `nginx -t` (on failure the previous files come back and nginx is not reloaded), then
   `systemctl reload nginx`;
7. the `pm2-logitrack` unit (enabled and started) and `pm2-logrotate` (50 MB, 14 files, compressed).

Check the server's `pg_hba.conf` allows `scram-sha-256` from `127.0.0.1/32` (Ubuntu's default does); the first
deploy's `migrate up` fails otherwise.

## 2. Firebase and FCM files (optional)

The web uses no Firebase at all since TW7 (no SDK, no custom-token bridge, no App Check). What remains is the
driver app's side: the account mirror into Firebase Auth and the 3.x APK's Firebase ID tokens at
`POST /v1/auth/exchange` (bridge mode `mobile`, P7a to P8), and the FCM pushes. Until the files exist the api
runs with `AUTH_FIREBASE_BRIDGE_MODE=off` and the worker with `FCM_ENABLED=false`. The project ids
(`logi-track-wrt-dev`) are already in the `.env`. As root on the VM:

```sh
# the bridge (the account mirror of the dev project and the APK's Firebase ID tokens)
install -o root -g logitrack -m 0440 firebase-sa.json /opt/logitrack/shared/secrets/firebase-sa.json
# push notifications (messaging-only service account)
install -o root -g logitrack -m 0440 fcm-sa.json /opt/logitrack/shared/secrets/fcm-sa.json
```

Then edit `/opt/logitrack/shared/.env`: `AUTH_FIREBASE_BRIDGE_MODE=mobile` (never `web` or `both`: no web page
signs in to Firebase any more, so `POST /v1/bridge/firebase-token` stays 404; the paths in
`GOOGLE_APPLICATION_CREDENTIALS` and `FCM_SERVICE_ACCOUNT_JSON` are already set) and `FCM_ENABLED=true`, and reload
the apps that read them (they read the `.env` again when they start; the api serves the bridge, the worker sends
the pushes):

```sh
bash /opt/logitrack/current/deploy/vm/rollout.sh pm2 reload logitrack-api logitrack-worker
```

pm2's own `reload` takes one name or `all` and silently drops a second name; `rollout.sh pm2 reload` with several
names reloads each of them in turn (`pm2 ls` then shows a fresh uptime for both).

The service account must belong to `FIREBASE_PROJECT_ID`. No Firebase console step concerns `logi.showkhun.co`
any more (TW7: no authorised domain, no App Check reCAPTCHA domain).

A VM that ran `AUTH_FIREBASE_BRIDGE_MODE=web` before TW7 (this one did, from 2026-10-11) moves to `mobile` (or
`off`) with the first post-TW7 release. Browsers used on the pre-TW7 web may still hold that bridge's Firebase
session (legacy claims, a refresh token that does not expire on its own); the post-TW7 web deletes it on logout,
on a session end and once on load, but a refresh token copied out of a browser stays valid until Firebase Auth's
`validSince` moves. Either revoke every session of each user who used the web (Security Center, or
`DELETE /v1/users/{id}/sessions`: that sets `validSince` through the account mirror, which runs in `web` and
`mobile` but not in `off`, so revoke before a switch to `off`; Appendix C §C.6.4 and §C.6.6), or accept the risk
explicitly where the Firebase project holds no real data, as staging's does.

## 3. First deploy

```sh
logitrack-api/deploy/vm/deploy.sh --web-build-env logitrack-api/deploy/vm/.env.web-build --dry-run   # the plan
logitrack-api/deploy/vm/deploy.sh --web-build-env logitrack-api/deploy/vm/.env.web-build
```

deploy.sh builds `bin/` (`GOOS=linux GOARCH=amd64 CGO_ENABLED=0`, every `cmd/` binary plus `vmenv`), builds the web
through `logitrack-web/Dockerfile` (`docker buildx --platform linux/amd64 --target standalone`, with a glibc
`node:26.15.0-bookworm-slim` base, because the standalone output runs on the VM's node rather than in the alpine
image) and uploads the release to `/opt/logitrack/releases/<git-sha>`. Both builds run on a clean export of the
commit (`git archive` of `logitrack-api`, `logitrack-web`, `shared-docs` and the workspace manifests), so the
release is exactly the commit it is named after: no ignored or untracked file of the checkout reaches it. A
checkout with uncommitted changes or untracked files under those paths is refused unless `--allow-dirty`, which
builds the working tree as it is, untracked files included, under the id `<git-sha>-dirty-<time>`; changes
elsewhere (e.g. `.claude/`) do not count. Then on the VM (`rollout.sh activate --pending`):

1. `migrate up` with the new binary (a fresh staging database: the whole chain, 0010 and 0011+ included);
2. until a first deploy has passed every check (no `shared/.first-deploy-done` yet):
   `seed --profile demo --allow-shared` (the multi-tenant demo profile; `APP_ENV=dev` loads in upsert mode) and
   `seed --bootstrap-admin` (`ssadmin@showkhun.co`, also in `PLATFORM_ADMIN_EMAILS`, so platform admin);
3. `current` switches to the release, `pm2 startOrReload ecosystem.config.cjs`, `pm2 save`;
4. checks on the VM: the internal `/readyz` (3301), the worker's and scheduler's `/readyz` (3304, 3305), the public
   `/healthz` (3302) = 200, the public `/v1/tasks` = 404, the web `/login` = 200;
5. checks from the operator's machine: `https://logi-api.showkhun.co/healthz` = 200,
   `https://logi.showkhun.co/login` = 200, `https://logi-api.showkhun.co/v1/tasks` = 404;
6. `rollout.sh confirm <id>`: the release is recorded as live in `shared/releases.log` (the first one also writes
   `shared/.first-deploy-done`), and the newest three releases are kept.

A failed check switches `current` back to the newest release that passed every check; the failed release is never
recorded, so neither a later rollback nor pruning counts it. On the very first deploy there is nothing to switch
back to: fix and deploy again. The seed and the bootstrap run again on every deploy until one passes every check;
both are idempotent (upsert, and an unchanged password changes nothing). To seed a database that was recreated
after the first deploy went live, delete `/opt/logitrack/shared/.first-deploy-done` before the next deploy, or run
the bootstrap by hand (section 6).

Sign in at `https://logi.showkhun.co/login` as `ssadmin@showkhun.co`. Demo users sign in with
`SEED_DEFAULT_PASSWORD`.

## 4. Later deploys

The same command from a newer commit of `mv-go`: no seed, `migrate up` first (expand/contract: the running release
keeps serving on the new schema), then the switch and the checks. When the release's seed generators add rows (a
seed PR such as T35's demo operations), deploy it with `--reseed`: `rollout.sh activate --reseed` then runs
`seed --profile demo --allow-shared` after `migrate up` and before the switch (`APP_ENV=dev` loads in upsert mode:
only missing rows; the admin bootstrap stays a first-deploy step). The top-up uses the new release's seed, which prices
the rows it adds from the rate tables and hubs the database holds (and, since T43, writes the generated statements from
the database's invoice sets, leaving out, with a warning, a party and month the VM already numbered through the API and
a sent or paid month whose rows the VM's pricing inputs price otherwise than stored); a failed top-up stops the deploy
with `current` unchanged. A top-up never updates a row the VM holds, so after the T43 one: the T35 trips of the routes
T43 now prices (the SPX demo hubs to SOCE and SOCN, CJSF-BPL -> SOCE, CJSF-LKB -> SPK890103) stay stored `no_rate`,
which `seed --verify` reports under invariant 2a, and the demo trucks keep their T26 mileage, next service and active
maintenance beside the maintenance records the top-up adds (the seed log names them). To price those trips, run the
trip billing backfill (`POST /v1/jobs/billing.backfill-trips` or the Income page) per party with `fromDateStr` on the
first day after the party's last sent or paid period, never over a sent or paid one: a first price is not
period-locked, so it would land after that statement's `sent_at` (invariant 5) in an invoice that does not carry it.
With the default anchor that is `2026-08-01` for SPX and CJSF (after the smoke SPX-202607-001 sent and CJSF-202607-001
paid); the July `no_rate` rows stay, reported by invariant 2a (Appendix D §D.1.7). A payroll run the application
already wrote for a driver, pay period and round the seed also generates (someone clicked "Generate payroll") is kept,
and that driver's seeded payroll, penalties and payout rows are skipped (a warning per run and a `kept N payroll
run(s)` line; Appendix D §D.1.7): deploy a release whose seed adds payroll rows (T46) with `--reseed` before anyone
generates payroll on staging (since TW7 the payroll pages read Go only). Keep `SEED_ANCHOR_DATE` as it was at the first seed: the master data is anchored to it, and another anchor
would add a second set of anchor-relative rows next to the first. Redeploying the commit that is already live is
refused; to apply an edited `.env`, reload instead (`rollout.sh pm2 reload <app>`). `deploy.sh --status` shows the
current release, the kept ones and the last activations, and says so when the current release was never
recorded as live (a deploy interrupted between the on-VM checks and `confirm`).

### 4.1. GitHub Actions staging deploy

`.github/workflows/staging-deploy.yml` automates later deploys with the existing `deploy.sh` / `rollout.sh`
flow. It never provisions, uses `--reseed` or `--allow-dirty`, or invokes `prod-sync.sh`. The owner must
finish sections 1–3 first: the VM must have a confirmed clean release and `shared/.first-deploy-done` from
a successful first deploy. Do not create that marker by hand to enable automation.

**Owner setup (once):**

1. Put the workflow and both helpers, `.github/scripts/staging-deploy.py` and
   `.github/scripts/staging-deploy-selftest.py`, on **`mv-go` only**. `main` serves live production and must
   not receive this workflow or its helpers; do not open a PR into `main` for this automation.
2. In repository **Settings → Environments → New environment**, create `staging`. If its deployment
   branch policy is restricted, allow `mv-go`. Required reviewers are optional if the owner wants approval
   before each deploy.
3. On the operator's trusted machine, create a dedicated SSH key for this environment:

   ```sh
   ssh-keygen -t ed25519 -N '' -C github-actions-staging -f "$HOME/.ssh/logitrack-staging-actions"
   ```

   From a trusted VM console, prepare root's key file, then append the public key from
   `logitrack-staging-actions.pub` with the `restrict` prefix. Replace the placeholder below with only
   that public key's base64 field; the private key belongs in the GitHub secret, never on the VM:

   ```sh
   install -d -m 0700 -o root -g root /root/.ssh
   touch /root/.ssh/authorized_keys
   chown root:root /root/.ssh/authorized_keys
   chmod 0600 /root/.ssh/authorized_keys
   cat >> /root/.ssh/authorized_keys <<'KEY'
   restrict ssh-ed25519 <public-key-base64> github-actions-staging
   KEY
   ```

   The `restrict` authorized-key option is compatible (no forwarding or PTY); an optional
   `restrict,from="<fixed-runner-CIDR>"` prefix needs runners with that fixed egress range. Do not add a shell
   forced command without a purpose-built deployment wrapper: the kit sends tar over SSH and executes
   several remote commands; it does not currently use scp or rsync. These restrictions still grant broad
   root command execution to the key. A dedicated non-root deploy user is not supported by this kit:
   `rollout.sh` requires UID 0 and uses `chown` and `runuser`.
4. From a trusted VM console, obtain the SSH host public key and its fingerprint:

   ```sh
   cat /etc/ssh/ssh_host_ed25519_key.pub
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

   Verify the fingerprint through that trusted access and pin the public key in known_hosts format,
   `<actual-SSH-host> ssh-ed25519 <host-public-key>`. Do not establish trust with a runtime `ssh-keyscan`.
5. Add these **environment secrets** to `staging`:

   | Secret | Value |
   |---|---|
   | `STAGING_SSH_KEY` | The dedicated private key, including its header, footer and newlines; usable without an interactive passphrase prompt |
   | `STAGING_SSH_KNOWN_HOSTS` | The verified known_hosts entry for the actual SSH hostname or IP |
   | `STAGING_WEB_BUILD_ENV` | The public `NEXT_PUBLIC_*` build-file contents described under Operator prerequisites; a comment-only file is valid when no optional values are needed |
   | `STAGING_SSH_HOST` (optional) | Actual SSH hostname or IP; defaults to `showkhun.co` |

   No SSH user secret is needed: the workflow connects as root. Its SSH alias is always `showkhun.co`,
   with `StrictHostKeyChecking yes`, `BatchMode yes`, `IdentitiesOnly yes` and no TTY. If the host secret
   overrides the destination, pin that actual hostname/IP in `STAGING_SSH_KNOWN_HOSTS`, not the alias.

**Automatic deploy:** the only trigger is a `push` to `mv-go` in this repository, using the workflow and
helpers from the pushed revision. The release stays pinned to that push's exact `github.sha`, even if
the branch advances while CI runs or approval is pending. The
gate polls roughly every 30 seconds, with a total 45-minute deadline and a 50-minute job timeout. It first
requires the latest matching `go-ci` run to complete successfully, then queries `CI` for the same SHA.
Only upstream runs with event `push` and `head_branch` exactly `mv-go` count. If `CI` is absent after
`go-ci` completes, it is optional (its path filter may exclude the push); if a matching `CI` run exists,
the gate waits for it and requires success. Success for another SHA, branch, event or repository never
satisfies the gate. Failed, cancelled or timed-out CI, the gate deadline, and API errors fail closed;
transient API failures have bounded retries and cannot be mistaken for an absent optional run.

The workflow passes `--public-checks-from-vm` because Cloudflare returns 403 for GitHub runner IPs.
Public checks still go through DNS → Cloudflare → nginx → app, with the same retries and rollback,
but originate from the VM over SSH.

After the deploy job obtains its slot and environment approval, it rechecks the same SHA's CI results
before writing deployment credentials. This check does not poll while holding the deployment slot: if
required CI is no longer completed and successful (for example, a rerun is pending), deployment fails
immediately. A matching optional `CI` run that now exists must also be completed and successful.

**Manual retry:** in Actions, open an existing staging deploy run triggered by a push to `mv-go` and
choose **Re-run all jobs**. This retries that run's original SHA and enforces the same CI gate; it does
not select the current branch tip or bypass CI. For an operator-driven deploy, use `deploy.sh` as in
section 4. The currently live SHA is skipped by the workflow; use `rollout.sh pm2 reload <app>` to apply
VM `.env` changes. Use section 5's operator rollback for an older release.

Only the deploy job uses concurrency group `staging-deploy`, with `cancel-in-progress: false`. Gate
jobs for separate pushes run concurrently, so CI polling does not occupy the deploy slot. A running
deploy is never cancelled; GitHub keeps one pending deploy and a newer one replaces it, which loses
nothing because the newer mv-go commit contains the older one. Commit order is checked again after the
deploy job obtains its slot.
See [GitHub's concurrency rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).
The job reads `deploy.sh --status` before building: the same SHA or an ancestor of the confirmed live SHA
is skipped. Missing live state, a dirty release, an unconfirmed current release, or unrelated commit history
fails closed for operator investigation. It checks out and builds the exact validated SHA, using the native
x64 `ubuntu-24.04` runner and Docker buildx for `linux/amd64`; QEMU is unnecessary.

SSH and web-build secret files are temporary, mode 0600, and removed by cleanup on success or failure.
Whole secret values and individual web-build values are registered for masking before use. Deploy output
stays in the job log; no log or secret artifacts are uploaded. The job summary records the selected SHA and,
when the migration's JSON output supplies it, `schema_version`.

GitHub concurrency does not lock an operator's deploy or the VM's production-copy sync. Coordinate those
operations with the workflow. Avoid cancelling a deploy during migration or public checks: a lost runner or
SSH connection can leave a migrated database or a switched but unconfirmed release. Inspect
`deploy.sh --status` and the job log, verify health, then confirm or roll back manually as appropriate.
Rollback does not reverse migrations; every release still needs expand/contract compatibility.

## 5. Rollback

```sh
logitrack-api/deploy/vm/deploy.sh --rollback              # to the release that was live before the current one
logitrack-api/deploy/vm/deploy.sh --rollback --to <sha>   # to a kept release
```

Rollback switches `current` and reloads pm2; no migration runs backwards. Only a release that passed every check,
the public ones from the operator's machine included, is recorded as live (`deploy.sh` activates with `--pending`
and confirms after the public checks), so a rollback never returns to a release that failed one; `--to` picks any
kept release explicitly.

## 6. Where the admin password is

Only in the VM's `.env`, never printed by any script:

```sh
grep BOOTSTRAP_ADMIN_PASSWORD /opt/logitrack/shared/.env     # as root
```

To change it, edit that value (at least `PASSWORD_MIN_LENGTH` characters) and run the bootstrap again as root: the
same password changes nothing, a new one is set and revokes that user's sessions.

```sh
runuser -u logitrack -- env -i HOME=/home/logitrack PATH=/usr/bin:/bin /opt/logitrack/current/deploy/vm/run-app.sh seed --bootstrap-admin
```

## 7. Backups

Nightly, off the VM (owner's storage), and before risky changes. As root, into a directory only root can enter:
the dump holds every tenant's data and the password hashes, the media archive the private photos, and the secrets
archive every credential, the JWT signing key included. `umask 077` makes every file 0600 (root's default umask
would leave them readable by every account of this shared VM).

```sh
install -d -m 0700 -o root -g root /var/backups/logitrack
( umask 077
  d=/var/backups/logitrack; t=$(date +%F)
  # database (PostgreSQL 18 client of the logitrack cluster), custom format
  runuser -u postgres -- pg_dump --cluster 18/logitrack -Fc logitrack > "$d/logitrack-$t.dump"
  # local storage objects
  tar -C /opt/logitrack/shared -czf "$d/logitrack-media-$t.tgz" media
  # the .env and the secrets
  tar -C /opt/logitrack/shared -czf "$d/logitrack-secrets-$t.tgz" .env secrets )
```

Encrypt the secrets archive to the owner's key before it leaves the VM (e.g. `age -r <owner's public key>` or
`gpg -e -r <owner>`), keep every copy off the VM as private (0600), and prune the local copies
(`find /var/backups/logitrack -type f -mtime +7 -delete`).

Restore as the superuser and keep the owners the dump records. The five R66 roles are cluster-wide and still
exist, and a dump made without `-C` carries neither the database's owner nor its `CONNECT` grants, so the database
is created again the way `provision.sh` creates it. Never pass `--no-owner` or `--role` to `pg_restore`: the
SECURITY DEFINER helpers (task and invoice numbering, the scope helpers of the RLS policies, the driver-link
trigger) must stay owned by `logitrack_rls_definer` (BYPASSRLS). Owned by the migrator they run under RLS, and
numbering fails with `new row violates row-level security policy` (42501) although the restore itself succeeds.
TimescaleDB wants the extension created before the restore and the database in restore mode around it
(`timescaledb_pre_restore()` / `timescaledb_post_restore()`), at the version the dump was taken with. pg_dump's
warning of circular foreign keys on `continuous_agg` is about TimescaleDB's own catalog and expected.

```sh
d=/var/backups/logitrack; t=2026-10-11          # the dump to restore
bash /opt/logitrack/current/deploy/vm/rollout.sh pm2 stop all
runuser -u postgres -- psql --cluster 18/logitrack -X -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS logitrack" \
  -c "CREATE DATABASE logitrack TEMPLATE template0 ENCODING 'UTF8'" \
  -c "ALTER DATABASE logitrack OWNER TO logitrack_migrator" \
  -c "REVOKE CONNECT ON DATABASE logitrack FROM PUBLIC" \
  -c "GRANT CONNECT ON DATABASE logitrack TO logitrack_app, logitrack_etl, logitrack_readonly"
runuser -u postgres -- psql --cluster 18/logitrack -X -v ON_ERROR_STOP=1 -d logitrack \
  -c "CREATE EXTENSION timescaledb" -c "SELECT timescaledb_pre_restore()"
runuser -u postgres -- pg_restore --cluster 18/logitrack --single-transaction -d logitrack < "$d/logitrack-$t.dump"
runuser -u postgres -- psql --cluster 18/logitrack -X -v ON_ERROR_STOP=1 -d logitrack -c "SELECT timescaledb_post_restore()"
# two equal numbers, not 0 (8|8 at migration 0011): every SECURITY DEFINER helper is logitrack_rls_definer's
runuser -u postgres -- psql --cluster 18/logitrack -X -d logitrack -tAc "SELECT count(*) FILTER (WHERE proowner = 'logitrack_rls_definer'::regrole), count(*) FROM pg_proc WHERE prosecdef AND pronamespace = 'public'::regnamespace"
bash /opt/logitrack/current/deploy/vm/rollout.sh pm2 restart all
```

The dump replaces the database: take a dump of the current one first if it may still matter. Media come back
with `tar -C /opt/logitrack/shared -xzf <media archive>`. On a rebuilt VM, put `.env` and `secrets/` back
(`tar -C /opt/logitrack/shared -xzf <secrets archive>`) before `deploy.sh --provision`, which keeps their values
and sets the role passwords from them. Redis and RabbitMQ are not backed up: Redis holds caches and hot copies
(idempotency keys are also durable rows in PostgreSQL), and RabbitMQ holds work in flight; inspect its
dead-letter queues before a restore if they matter.

## 8. Publishing a driver-app APK

`bin/release` (cmd/release, T52) replaces `logitrack-web/scripts/publish-mobile-release.mjs`. It runs here, on the
private network: it reads only `GO_API_INTERNAL_URL` (`run-app.sh` gives it the internal listener of `kit.conf`)
and `RELEASE_API_KEY`, uploads the APK to the api's internal listener (`STORAGE_BACKEND=local`: the file lands
under `shared/media/public/app_releases/`), checks that `https://logi.showkhun.co/media/app_releases/...` serves
it, and records the release. **Publishing never changes the version floor** (ADR 0007): a person raises it on the
Security Center's mobile-release page (`PUT /v1/app-releases/floor`, which refuses API keys).

Once: a platform admin creates the key, `{"name": "release-vm", "scope": "release_publisher", "capabilities":
["security:manage_mobile_release"]}` posted to `POST /v1/api-keys` (the Security Center's API-keys page, or that
call from the admin's signed-in browser through the BFF, `/api/go/v1/api-keys`). The secret is shown once: put it
in the `.env` as root (`RELEASE_API_KEY=`, an editor, never a command line). Revoking the key (`DELETE
/v1/api-keys/{id}`) or rotating `API_KEY_PEPPER` stops publishing until a new key is set.

Each release (the APK readable by the `logitrack` user, e.g. copied to `/tmp`): `release status` shows the gate
this deployment serves, a dry run hashes the APK and prints what the publish would do to that gate (it exits 1
with the reason and the next step when the api would refuse the publish), then the publish.

```sh
runuser -u logitrack -- env -i HOME=/home/logitrack PATH=/usr/bin:/bin /opt/logitrack/current/deploy/vm/run-app.sh release status
runuser -u logitrack -- env -i HOME=/home/logitrack PATH=/usr/bin:/bin /opt/logitrack/current/deploy/vm/run-app.sh release publish --flavor=dev --apk=/tmp/app-dev-release.apk --version=3.6.0 --build-number=1 --switch-flavor --dry-run
runuser -u logitrack -- env -i HOME=/home/logitrack PATH=/usr/bin:/bin /opt/logitrack/current/deploy/vm/run-app.sh release publish --flavor=dev --apk=/tmp/app-dev-release.apk --version=3.6.0 --build-number=1 --switch-flavor --notes="..."
```

The deployment serves one flavor (the first publish sets it). Publishing the other one is refused
(`flavor_mismatch`) unless `--switch-flavor`, and a switch is refused while a version floor is set (`floor_set`):
the floor applies to the served flavor only, so the switch would put it on the other fleet without anyone
choosing to. **The demo seed serves `prod` with the floor 3.4.0**, so the first `dev` publish above takes two
steps: a platform admin removes the floor (`PUT /v1/app-releases/floor` with `{"minAllowedVersion": null}`, from
the signed-in browser through the BFF at `/api/go/v1/app-releases/floor`, as for the key; the mobile-release page
does it once it reads Go, T54), then the publish with `--switch-flavor` (once: later `dev` publishes drop it). Set
a floor for the `dev` fleet afterwards, when it is ready. A publish never writes the floor; it is also refused when
the new version would become the latest below the floor (`floor_above_version`). `release status --flavor=prod`
on a `dev` deployment shows the empty gate `prod` devices see and names the flavor served.

With the Gradle `output-metadata.json` next to the APK, `--metadata=FILE` replaces `--apk`, `--version` and
`--build-number` and refuses a split-per-ABI build, another version and the other flavor's applicationId. A
published version is immutable (bump the version); `--force` only replaces an upload that was never published.
If a publish is cut off before it answers (an SSH drop), rerun the same command: a build that was published
already answers "Already published" without uploading again. Installed 3.x APKs read their floor and link
from Firestore `settings/mobile_app`, which the `firestore.shadow` consumer projects from this gate (T52R) only
where `COMPAT_PROJECTION_ENABLED` is on and `PG_OWNED_DOMAINS` holds `mobile_release`; this VM runs PostgreSQL
only (both off), so here a publish or a floor reaches `GET /v1/mobile/settings` only, and
the mobile-release page reads that gate from Go (since TW7 it has no Firestore source to switch to). A
deployment whose Firestore project serves a fleet moves the domain and the projection together after freezing
the gate's writers (developer-spec.md §12.2, the T52R rollout), and serves this web only after that switch: until
then it keeps a pre-TW7 web image, whose flag still hides the Go page (developer-spec.md §10.13, the TW7
precondition).

### Cartrack history (migration 0037)

For a VM collecting live status, configure one Cartrack account in `shared/.env`. Set
`CARTRACK_API_BASE_URL` to the provider origin, supply `CARTRACK_API_USERNAME` and
`CARTRACK_API_PASSWORD` for the worker and set `CARTRACK_SYNC_ENABLED=true` for the scheduler.
Reload the worker and scheduler after a configuration change. Leave the flag off on other copies.
The scheduler queues `cartrack.sync` every three minutes. Verify successful jobs, unmatched counts
and `max(received_at)` on `cartrack_fixes`. A repeated device timestamp produces no new row.

The latest markers remain in `vehicle_locations`. History uses the original GPS time, skips
missing timestamps, events older than 30 days at intake, times over five minutes ahead and
events before a new vehicle binding. This intake limit does not delete stored history.
Keep IDs as trimmed strings including leading zeros. Resolve any trim collisions before migrating.
When TimescaleDB is installed, check that both history tables appear in
`timescaledb_information.hypertables` and only the migrator can use the private chunk schema.

`GET /v1/gps/tracks` accepts `source=tracker` (the API default), `source=cartrack`
or `source=auto` (the web default). Auto prefers tracker batches overlapping the Bangkok day
and otherwise returns Cartrack snapshots. Select Cartrack explicitly to see that feed on a
day that has data from both.

Each scheduled run also scans the fleet Events API for the last 15 minutes, plus one
older window. After an outage it resumes up to six hours of missing data per run.
Otherwise it walks back through the last 30 days one hour at a time for late reports.
The account uses Bangkok time. Check `jobs.result->'events'` for the last confirmed
boundary (`through`), scan status (`failed`), and page counters. The live position
update remains available if the event scan fails. Events never update live markers.

Run `runuser -u logitrack -- /opt/logitrack/current/deploy/vm/run-app.sh worker cartrack-backfill`
for a one-off import of the last 30 days. Optional `--from` and `--until` accept
whole RFC3339 seconds, start inclusive and end exclusive. Each completed Bangkok day
or partial day prints its counts. If interrupted, rerun from the last completed
`Until` using the original end time. Incomplete pages do not advance the boundary.
The database ignores duplicates on the same vehicle ID and GPS event time.

## 9. Loading a production copy (etl)

Replaces the demo seed with a copy of a Firestore project's data, for staging on realistic rows. Only the
database is copied; everything else stays this VM's own: local storage (no `media-copy`, so the copy's photos and
documents have no file here), the `showkhun-project` bridge and FCM, Cartrack and the other integrations off.

- **The source is only read.** `etl dump` runs off the VM with the key of a service account that holds
  `roles/datastore.viewer` (Cloud Datastore Viewer) and nothing else on the source project, so no write can reach
  it. The `.env` never holds a key of the source project (section 10 keeps a read-only one root's alone), and it keeps `ETL_FIRESTORE_PROJECT_ID`,
  `GOOGLE_APPLICATION_CREDENTIALS`, `ETL_SYNC_ENABLED=false` and `COMPAT_PROJECTION_ENABLED=false` as they are;
  `mirror`, `project` and `export-back` are never run here.
- **The copy holds personal data** (drivers, phones, the Auth export's password hashes): the files live under
  `shared/etl-import` (root:logitrack, no access for others) and are deleted once the load is checked.
- **Never `deploy.sh --reseed` afterwards**: it tops the demo seed up on top of the copy. A plain deploy migrates
  only (`shared/.first-deploy-done` stays).

Off the VM, in `logitrack-api/` (`sec/` is gitignored). The source project is the one of the old web `.env`;
its value is read when the command runs and written nowhere:

```sh
src=$(sed -n 's/^NEXT_PUBLIC_FIREBASE_PROJECT_ID=//p' .env.old.prod | tr -d '\r')   # the file may have CRLF line ends
# 1. owner: Console of $src -> IAM -> service account etl-reader, role Cloud Datastore Viewer only -> JSON key
#    saved as sec/prod-reader-sa.json
# 2. owner: the Auth export (signed in as the owner; a secret: hashes and salts)
npx -y firebase-tools@15.33.0 auth:export sec/prod-auth-export.json --format=json --project "$src"
#    with a key instead of the owner's login (the etl-reader key cannot export Auth): firebase-tools prefers a cached
#    `firebase login` over GOOGLE_APPLICATION_CREDENTIALS, so hide it with an empty config directory
#    XDG_CONFIG_HOME=$(mktemp -d) GOOGLE_APPLICATION_CREDENTIALS=$PWD/sec/<key>.json npx -y firebase-tools@15.33.0 auth:export ...
# 3. the dump (read only; dump does not use OWN_FLEET_TENANT_ID, any uuid passes its check)
APP_ENV=local OWN_FLEET_TENANT_ID=$(uuidgen | tr 'A-Z' 'a-z') ETL_FIRESTORE_PROJECT_ID="$src" \
  GOOGLE_APPLICATION_CREDENTIALS=sec/prod-reader-sa.json go run ./cmd/etl dump --collections=all --out=sec/prod-dump
# 4. to the VM (logitrack writes the reports into the directory; the files of sec/ arrive 0600, so group read)
tar -C sec -czf - prod-dump prod-auth-export.json | ssh showkhun.co 'umask 027
  install -d -m 0770 -o root -g logitrack /opt/logitrack/shared/etl-import
  tar -C /opt/logitrack/shared/etl-import --no-same-owner -xzf - && chgrp -R logitrack /opt/logitrack/shared/etl-import &&
  chmod -R g+rX,o-rwx /opt/logitrack/shared/etl-import'
```

On the VM, as root, after a deploy that has `run-app.sh etl`: take the backup of section 7 (the database, then
the media), stop the apps, create the database again as section 7 does (its first `psql` command, then the
extensions as "The PostgreSQL 18 cluster" shows; no restore), migrate, then load. Each step has a dry run first;
`auth-import` comes before `load` (the drivers load links the logins by `authId`), and the admin seed before
`auth-rbac` (its actor, the first `PLATFORM_ADMIN_EMAILS` address, needs a users row).

```sh
run() { runuser -u logitrack -- env -i HOME=/home/logitrack PATH=/usr/bin:/bin /opt/logitrack/current/deploy/vm/run-app.sh "$@"; }
d=/opt/logitrack/shared/etl-import
run migrate up
run etl auth-import --export=$d/prod-auth-export.json --dump=$d/prod-dump --report=$d/migration_users_report.csv --dry-run
run etl auth-import --export=$d/prod-auth-export.json --dump=$d/prod-dump --report=$d/migration_users_report.csv
run etl load --dump=$d/prod-dump --report=$d/load-report.json --dry-run
run etl load --dump=$d/prod-dump --report=$d/load-report.json
run seed --bootstrap-admin                          # BOOTSTRAP_ADMIN_EMAIL again (the new database has no user)
run seed bootstrap-platform-admins                  # PLATFORM_ADMIN_EMAILS of the .env
run etl auth-rbac --dump=$d/prod-dump --report=$d/migration_rbac_report.csv
run etl reconcile --dump=$d/prod-dump --out=$d     # exit 2 on a mismatch
run etl quarantine list
run etl status
# the caches still hold the demo's rows under the same own-fleet tenant id
docker exec logitrack-redis sh -c "redis-cli --scan --pattern 'lt:dev:*' | xargs -r redis-cli del" >/dev/null
bash /opt/logitrack/current/deploy/vm/rollout.sh pm2 restart all
```

Once the pages look right: `rm -rf /opt/logitrack/shared/etl-import` on the VM, `rm -rf sec/prod-dump
sec/prod-auth-export.json sec/prod-reader-sa.json` off it, and the owner deletes the key (or the whole
`etl-reader` account) in the source project's Console. Back to the demo: restore the section 7 dump.

## 10. Keeping the production copy fresh (prod-sync, daily at 15:00)

`logitrack-prod-sync.timer` runs `prod-sync.sh` once a day at 15:00 (VM time, Asia/Bangkok) and brings the copy of
section 9 up to date. It never wipes: each run continues from the checkpoints the last load left (`etl.source_docs`
keeps every document's update time, `etl.watermarks` each collection's high mark). Owner's choices of 2026-11-22:
incremental, no media, a read-only key on the VM, no alerting beyond the failed unit.

One run, as root, under a lock (a run by hand while the timer's run is going logs `skipped`):

1. `etl dump --collections=all` (every document: Firestore cannot list "changed since" without a timestamp field;
   about 7,000 documents, 1 run a day, inside the free tier) and `firebase-tools auth:export`, as root with the key
   of `/etc/logitrack/prod-sync.env`, into `shared/prod-sync/run.*` (deleted when the run ends, failed or not);
2. as `logitrack` through `run-app.sh`: `etl auth-import` (accounts staging lacks; existing ones are skipped),
   `etl load` (upserts the documents whose update time is newer; one transaction, so a failure rolls back whole and
   the database keeps its last good load), `seed bootstrap-platform-admins`;
3. a flush of the read-through cache (`lt:*:cache:*` in logitrack-redis; sessions stay), `etl status`, and the stamp
   `shared/prod-sync/last-success`.

What survives a run: everything made on staging (users, passwords, rows testers created), the platform_admin
grants, the Own fleet support-access consent. A staging edit of a row that came from production lasts until
production changes that document. Not synced: media (no `media-copy`; local storage), documents deleted in
production (their rows stay), `permissions_config` (run `auth-rbac` of section 9 by hand), legacy passwords
(`FIREBASE_SCRYPT_*` stay empty here: imported accounts sign in with Google or a reset). A deploy during a run may
fail its migrate or the run (each rolls back); run the failed one again.

**Install** (once; needs the section 9 copy loaded and a deploy that ships `prod-sync.sh`). The owner creates, in
the source project's Console, a service account with **Cloud Datastore Viewer** and **Firebase Authentication
Viewer** only (no writer role: the job is unattended) and saves its JSON key as `sec/prod-sync-reader.json` off the
VM. Then, from `logitrack-api/` (the project id is read from the old web `.env` when the command runs):

```sh
ssh showkhun.co 'install -d -m 0755 /opt/logitrack-sync-tools &&
  PATH=/opt/node-v26.15.0/bin:$PATH npm install --prefix /opt/logitrack-sync-tools --no-fund --no-audit firebase-tools@15.33.0 >/dev/null'
ssh showkhun.co 'install -d -m 0700 /etc/logitrack && umask 077 && cat >/etc/logitrack/prod-reader-sa.json &&
  chmod 0400 /etc/logitrack/prod-reader-sa.json' <sec/prod-sync-reader.json
src=$(sed -n 's/^NEXT_PUBLIC_FIREBASE_PROJECT_ID=//p' .env.old.prod | tr -d '\r')
printf 'PROD_SYNC_PROJECT_ID=%s\nPROD_SYNC_CREDENTIALS=/etc/logitrack/prod-reader-sa.json\n' "$src" |
  ssh showkhun.co 'umask 077 && cat >/etc/logitrack/prod-sync.env'
rm sec/prod-sync-reader.json
```

On the VM, as root:

```sh
k=/opt/logitrack/current/deploy/vm
install -m 0644 $k/logitrack-prod-sync.service $k/logitrack-prod-sync.timer /etc/systemd/system/
install -m 0644 $k/logitrack-prod-sync.logrotate /etc/logrotate.d/logitrack-prod-sync
systemctl daemon-reload
bash $k/prod-sync.sh --dry-run          # set-up only: no read, no write
bash $k/prod-sync.sh --no-commit        # reads production; auth-import and load roll back
systemctl start logitrack-prod-sync.service     # the first run (waits for it; non-zero when it failed)
systemctl enable --now logitrack-prod-sync.timer
```

**Run once by hand:** `systemctl start logitrack-prod-sync.service`.

**After a release changes how a collection maps** (a field the load did not carry before): the timer's runs apply
only documents production changed since, so run once, as root, `bash /opt/logitrack/current/deploy/vm/prod-sync.sh
--reapply tasks` (a comma list of collections). It adds a second load of just those collections with `--force`;
`etl load` emits no domain events, so the reapplied rows notify nobody. The first deploy with the GPS tracker mapping
(migration 0032, ADR 0034) needs `--reapply gps_device_keys,gps_tracks` once: earlier runs recorded those documents
dropped, and they rarely (keys) or never (tracks) change at source. A named collection the dump lacks (production
has no document of it yet; Firestore lists no empty collection) is skipped with `reapply: <name> is not in the
dump`, and the run goes on with the others.

**The last run:**

```sh
systemctl list-timers logitrack-prod-sync.timer        # last and next run
systemctl status logitrack-prod-sync.service           # "failed" = the last run failed
cat /opt/logitrack/shared/prod-sync/last-success       # time and release of the last good run
tail -n 100 /opt/logitrack/shared/logs/prod-sync.log   # also journalctl -u logitrack-prod-sync.service
```

**Disable:** `systemctl disable --now logitrack-prod-sync.timer`. To remove it too: delete the two units and
`/etc/logrotate.d/logitrack-prod-sync`, `systemctl daemon-reload`, `rm -rf /etc/logitrack/prod-sync.env
/etc/logitrack/prod-reader-sa.json /opt/logitrack-sync-tools`, and the owner deletes the key in the Console.

## Operations

- Logs: `/opt/logitrack/shared/logs/<program>.{out,err}.log`; `rollout.sh pm2 logs logitrack-api --lines 200`;
  nginx `/var/log/nginx/logitrack-{web,api}.{access,error}.log`. The access log drops query strings (signed
  media URLs, SSE tickets), and evidence requests appear there as `/evidence/-` with their status only. The error
  log writes the full request line, query included, when an upstream fails (connection refused while pm2
  restarts an app, a timeout, a 413), so the locations whose URI carries a credential (`/evidence`, `/media` and
  `/v1/mobile/events` on logi-api; `/media/` and the BFF's `/api/go/v1/uploads/local/` on logi) log errors at
  `crit` only: their failures show as 502, 504 or 413 in the access log and in the apps' own logs. Other upstream
  errors keep their full request line. (Password-reset tokens travel in the URL fragment and never reach nginx.)
- Settings: edit `/opt/logitrack/shared/.env` as root, then `rollout.sh pm2 reload <app>`. Raising
  `UPLOAD_MAX_BYTES` needs the same `client_max_body_size` in both vhosts (`nginx/`).
- Web domain flags: none since TW7. Every page reads and writes through Go (`/api/go`), whatever
  `WEB_FLAG_OVERRIDES` says; `GET /v1/config/web-flags` still answers but the web no longer reads it. This VM runs
  PostgreSQL only, so set `PG_OWNED_DOMAINS=all`: every Go write then lands in PostgreSQL, where the pages read it
  (with a domain left out the operations, chat and leave writes answer `503 write_back_unconfigured`, below).
- Operations writes (T31): the task, trip, standby-backfill and incident write routes write PostgreSQL only while
  `operations` is in `PG_OWNED_DOMAINS` (this VM has no Firestore). With it absent they would write Firestore first
  (the class C write-back), and since `WRITEBACK_FIRESTORE_PROJECT_ID` stays empty here they answer `503
  write_back_unconfigured` instead: set `PG_OWNED_DOMAINS=all` (or at least add `operations`) and reload
  `logitrack-api`. Never set `WRITEBACK_FIRESTORE_PROJECT_ID` on this VM: it would point
  the api's writes at a real Firestore project.
- Chats (T47): chats are class C (the 3.x APKs write them in Firestore until P7b), so the chat write routes
  (`/v1/chats*`, `/v1/mobile/chat*`) write PostgreSQL only when `PG_OWNED_DOMAINS` holds every domain (`all`), like
  the leave decisions below; `comms` alone is not enough (it moves only the broadcasts, T48). With any domain left
  out they answer `503 write_back_unconfigured` (this VM has no Firestore to write back to). To serve them here set
  `PG_OWNED_DOMAINS=all`, then reload `logitrack-api`. The chat console and broadcast pages read Go only (T50, and
  since TW7 there is no Firestore console to fall back to; the open room joins SSE `chat:{id}`). A driver's chat pushes to the assigned admin only with `NOTIFY_ADMIN_ON_DRIVER_MESSAGE=true` (worker,
  off by default).
- Leave decisions (T45): leave requests are written by the 3.x APKs in Firestore until P7b, so
  `POST /v1/leave-requests/{id}/approve|reject|cancel` write PostgreSQL only when `PG_OWNED_DOMAINS` holds every
  domain (`all`, the P7b state, which fits this PostgreSQL-only VM). With any domain left out they are Firestore
  write-backs through the api's one Firestore client, which needs `WRITEBACK_FIRESTORE_PROJECT_ID`; this VM never
  sets it (see above), so they answer `503 write_back_unconfigured` unless `PG_OWNED_DOMAINS=all`. Holidays need
  nothing: they are written in PostgreSQL and their Firestore projection stays off with `COMPAT_PROJECTION_ENABLED`.
- Coexistence consumers (T24S): the VM runs PostgreSQL only, so `ETL_SYNC_ENABLED` and `COMPAT_PROJECTION_ENABLED`
  stay `false`: the worker then opens no ETL pool and no Firestore client, and its `etl.sync` and `firestore.shadow`
  queues drain without effect (a sweep command fails its job naming the switch, an event is answered unprojected).
  The worker never receives `ETL_DATABASE_URL` (not in `env-names/worker.txt`; `shared/.env` keeps it for seed):
  the mirror logs in as the BYPASSRLS `logitrack_etl` (R66) only on its own replica, `worker-sync`
  (`WORKER_CONSUMERS=sync`), which this VM does not run, and a worker refuses to start holding that URL without the
  mirror. Turning either switch on against a real Firestore project is an owner step (logitrack-api README
  "Coexistence"). `ETL_LISTEN_INTERVAL` (T29, the mirror's listeners) is in the worker's allow-list and
  `env.vm.example` but does nothing here: the listeners run only on `worker-sync` with `ETL_SYNC_ENABLED`, and so
  does the daily `etl.reconcile` cron.
- Cloudflare ranges: `nginx/logitrack-cloudflare-realip.conf` holds the list of
  https://www.cloudflare.com/ips/; update it there and run `deploy.sh --provision`.
- Switching storage to S3 later: fill `S3_*`, set `STORAGE_BACKEND=s3`, keep `LOCAL_MEDIA_*` while local rows
  exist (§9.11), reload api and worker.
- Removing the deployment (only on the owner's request): `systemctl disable --now pm2-logitrack`,
  `docker rm -f logitrack-redis logitrack-rabbitmq` and their volumes, the two vhosts, three snippets and the unit,
  `DROP DATABASE logitrack` and then the five `logitrack_*` roles, `/opt/logitrack` and the `logitrack` user.

## Tests

`go test ./deploy/vm/ ./tools/vmenv/` (part of `make test`): `bash -n`, the template against the real configuration
of api, worker, scheduler, migrate and seed (`STORAGE_BACKEND=local`, empty `S3_*`), `ecosystem.config.cjs` loaded in
node, every script run against a temporary tree with stub commands (dry runs change nothing; no generated secret
in any output or process argument; a second provision changes nothing; a JWT key path outside `shared/secrets/`
is refused; deploy from a clean export, refusal of untracked files, rollback, the public-check failure path,
the first-deploy seed and the `--reseed` top-up of a later deploy, pruning; the section 2 reload; the backup commands' modes; prod-sync.sh's refusal of a readable key, dry run, step order, `--no-commit`, `--reapply`, failed load and lock). With `-tags=integration`
(`make test-integration`, or `make vm-check`): `nginx -t`, the routing of both vhosts and the error logs of an
unreachable upstream (no credential in them) under `nginx:1.24` with a dummy certificate at the real paths,
shellcheck over every script, and section 7's restore run as written on PostgreSQL 18 (definer owners kept,
`next_task_seq` works as `logitrack_app`).
