#!/usr/bin/env bash
# go-ci classifier, CI wait and aggregate regressions on throwaway repositories and a stub gh.
# Needs git and jq; all temporary state is removed on exit. Also exercises the six-shard wrapper.
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/go-ci-selftest.XXXXXX")
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT

failed=0
check() { # check NAME WANT GOT
  if [ "$2" = "$3" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: want '$2', got '$3'"
    failed=1
  fi
}

# --- go-ci-changes.sh ---------------------------------------------------------------------------

repo=$work/repo
git init -q -b mv-go "$repo"
git -C "$repo" config user.email selftest@example.invalid
git -C "$repo" config user.name go-ci-selftest
git -C "$repo" config commit.gpgsign false
git -C "$repo" config core.hooksPath /dev/null
# commit FILE...: change each FILE in one commit on the current branch; prints the new SHA.
commit() {
  local f
  for f in "$@"; do
    mkdir -p "$repo/$(dirname "$f")"
    echo "$RANDOM" >>"$repo/$f"
    git -C "$repo" add -f "$f"
  done
  git -C "$repo" commit -qm "edit $*"
  git -C "$repo" rev-parse HEAD
}
base=$(commit README.md)

# changes NAME EVENT REF [VAR=VALUE...]: run go-ci-changes.sh; prints "go=... web=...".
changes() {
  local out=$work/output-$1
  : >"$out"
  (cd "$repo" && env GITHUB_EVENT_NAME="$2" GITHUB_REF="$3" GITHUB_SHA="$(git rev-parse HEAD)" \
    GITHUB_OUTPUT="$out" "${@:4}" "$here/go-ci-changes.sh" >/dev/null)
  echo "go=$(sed -n 's/^go=//p' "$out") web=$(sed -n 's/^web=//p' "$out")"
}

# pr NAME FILE...: a branch off $base changing FILE..., checked as a pull request into mv-go.
pr() {
  local name=$1 head
  shift
  git -C "$repo" checkout -qb "mv-go-$name" "$base"
  head=$(commit "$@")
  changes "$name" pull_request "refs/pull/1/merge" BASE_SHA="$(git -C "$repo" rev-parse mv-go)" HEAD_SHA="$head"
}

check "pr changing ci.yml only" "go=true web=true" "$(pr ciyml .github/workflows/ci.yml)"
check "pr changing ci.yml and a web page" "go=true web=true" \
  "$(pr ciweb .github/workflows/ci.yml logitrack-web/app/page.tsx)"
check "pr changing a web component" "go=false web=true" "$(pr web logitrack-web/components/x.tsx)"
check "pr changing Go code" "go=true web=false" "$(pr api logitrack-api/main.go)"
check "ci.yml-only PR sets the wait safeguard" true "$(sed -n 's/^ci_yml=//p' "$work/output-ciyml")"
check "ci.yml plus web PR sets the wait safeguard" true "$(sed -n 's/^ci_yml=//p' "$work/output-ciweb")"
check "web-only PR does not set the wait safeguard" false "$(sed -n 's/^ci_yml=//p' "$work/output-web")"
check "pr changing another workflow" "go=true web=true" "$(pr deploy .github/workflows/deploy.yml)"
check "ordinary docs" "go=false web=false" "$(pr readme README.md)"
check "web-only route outside mapped app" "go=false web=true" "$(pr landing logitrack-web/app/page.tsx)"
for input in go.mod go.sum Makefile api/openapi.yaml migrations/001.sql \
  logitrack-api/go.mod logitrack-api/go.sum logitrack-api/Makefile logitrack-api/api/routes.txt \
  logitrack-api/migrations/001.sql logitrack-api/testdata/golden/hr/vectors.json \
  logitrack-api/internal/security/feed.go shared-docs/schemas/x.ts shared-docs/specs/mv-go/A-data-model.md \
  developer-spec.md package.json pnpm-lock.yaml pnpm-workspace.yaml shared-docs/package.json \
  logitrack-web/public/fonts/font.ttf logitrack-web/Dockerfile logitrack-web/lib/capabilities.ts \
  logitrack-web/app/app/fleet/page.tsx .github/actions/setup-go/action.yml .github/scripts/go-ci-test-weights.txt; do
  check "shared input $input" "go=true web=true" "$(pr "shared-$RANDOM" "$input")"
done
check "VM README contract" "go=true web=false" "$(pr vm-readme logitrack-api/deploy/vm/README.md)"
check "web design contract" "go=false web=true" "$(pr web-design logitrack-web/DESIGN.md)"
# ci.yml filters include all web/shared files, including docs and formerly excluded subtrees.
for input in logitrack-web/README.md shared-docs/README.md shared-docs/notes/change.md \
  shared-docs/evidence/result.txt shared-docs/adr/decision.md; do
  check "CI path filter covers $input" "go=false web=true" "$(pr "web-filter-$RANDOM" "$input")"
done
check "embedded text" "go=true web=false" "$(pr embedded logitrack-api/internal/auth/password/common.txt)"
check "unknown root input fails safe" "go=true web=true" "$(pr unknown build-settings.json)"
check "quoted filename" "go=true web=false" "$(pr quoted $'logitrack-api/line\nbreak.go')"
check "invalid comparison fails safe" "go=true web=true" \
  "$(changes missing pull_request refs/pull/1/merge BASE_SHA=missing HEAD_SHA=missing 2>/dev/null)"

# Renames/deletions must classify the original path, including when it moves out of the API.
git -C "$repo" checkout -qb rename-base "$base"
rename_base=$(commit logitrack-api/old.go)
git -C "$repo" checkout -qb rename-head
mkdir -p "$repo/logitrack-web"
git -C "$repo" mv logitrack-api/old.go logitrack-web/new.ts
git -C "$repo" commit -qm rename
check "rename across suites" "go=true web=true" \
  "$(changes rename pull_request refs/pull/1/merge BASE_SHA="$rename_base" HEAD_SHA="$(git -C "$repo" rev-parse HEAD)")"
git -C "$repo" checkout -qb deletion "$rename_base"
git -C "$repo" rm -q logitrack-api/old.go
git -C "$repo" commit -qm delete
check "deleted Go input" "go=true web=false" \
  "$(changes deletion pull_request refs/pull/1/merge BASE_SHA="$rename_base" HEAD_SHA="$(git -C "$repo" rev-parse HEAD)")"

# A ci.yml change already on the base branch is not the pull request's (three-dot range).
git -C "$repo" checkout -q mv-go
commit .github/workflows/ci.yml >/dev/null
check "pr behind a ci.yml change on its base" "go=false web=true" "$(pr docs shared-docs/notes.md)"
check "base-only ci.yml change does not set the safeguard" false "$(sed -n 's/^ci_yml=//p' "$work/output-docs")"

git -C "$repo" checkout -q mv-go
check "push to mv-go" "go=true web=true" "$(changes mvgo push refs/heads/mv-go BEFORE="$base")"
check "push of an api-v tag" "go=true web=true" "$(changes tag push refs/tags/api-v1.0.0 BEFORE=0000000)"

# --- go-ci-web-ci.sh ----------------------------------------------------------------------------

stub=$work/bin
mkdir -p "$stub"
# The stub answers `gh api PATH --jq EXPR` from $STUB: list.json for the runs of ci.yml (and logs
# the query), run.json for one run; run-1.json, run-2.json, ... are served in turn first.
cat >"$stub/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] && [ "$3" = --jq ] || { echo "stub gh: unexpected arguments: $*" >&2; exit 2; }
case "$2" in
  */actions/workflows/ci.yml/runs\?*)
    echo "$2" >>"$STUB/queries"
    json=$(cat "$STUB/list.json")
    ;;
  */actions/runs/*)
    n=$(( $(cat "$STUB/served" 2>/dev/null || echo 0) + 1 ))
    echo "$n" >"$STUB/served"
    if [ -f "$STUB/run-$n.json" ]; then json=$(cat "$STUB/run-$n.json"); else json=$(cat "$STUB/run.json"); fi
    ;;
  *) echo "stub gh: unexpected path $2" >&2; exit 2 ;;
esac
jq -r "$4" <<<"$json"
EOF
chmod +x "$stub/gh"

list_none='{"workflow_runs":[]}'
list_one='{"workflow_runs":[{"id":7,"created_at":"2026-10-11T10:00:00Z"},{"id":9,"created_at":"2026-10-11T10:05:00Z"}]}'
run() { printf '{"status":"%s","conclusion":%s,"html_url":"https://example.invalid/run/9"}' "$1" "$2"; }

# webci NAME EVENT CI_YML LIST [RUN...]: run go-ci-web-ci.sh against the stub; prints its exit code.
webci() {
  local dir=$work/stub-$1 rc=0 i=0 r
  mkdir -p "$dir"
  printf '%s' "$4" >"$dir/list.json"
  for r in "${@:5}"; do
    i=$((i + 1))
    printf '%s' "$r" >"$dir/run-$i.json"
    printf '%s' "$r" >"$dir/run.json"
  done
  env PATH="$stub:$PATH" STUB="$dir" GITHUB_REPOSITORY=o/r GITHUB_EVENT_NAME="$2" SHA=0123456789abcdef \
    CI_YML="$3" WEB_CI_POLLS=2 WEB_CI_POLL_SLEEP=0 WEB_CI_WAIT_SLEEP=0 \
    "$here/go-ci-web-ci.sh" >"$dir/log" 2>&1 || rc=$?
  echo "$rc"
}

check "no CI run, pull request" 0 "$(webci none-pr pull_request false "$list_none")"
check "no CI run, push to mv-go" 0 "$(webci none-push push false "$list_none")"
check "no CI run, pull request changing ci.yml" 1 "$(webci none-ciyml pull_request true "$list_none")"
grep -q '::error title=web-ci::this pull request changes .github/workflows/ci.yml' "$work/stub-none-ciyml/log" ||
  check "error names ci.yml" found missing
check "the queries name the commit and the event" 2 \
  "$(grep -c 'runs?head_sha=0123456789abcdef&event=pull_request&per_page=20$' "$work/stub-none-ciyml/queries")"
check "successful CI run, pull request changing ci.yml" 0 \
  "$(webci ok-ciyml pull_request true "$list_one" "$(run completed '"success"')")"
check "CI run in progress, then successful" 0 \
  "$(webci wait push false "$list_one" "$(run queued null)" "$(run in_progress null)" "$(run completed '"success"')")"
check "failed CI run" 1 "$(webci failed pull_request false "$list_one" "$(run completed '"failure"')")"
check "cancelled CI run" 1 "$(webci cancelled push false "$list_one" "$(run completed '"cancelled"')")"

check "skipped CI run fails" 1 "$(webci skipped push false "$list_one" "$(run completed '"skipped"')")"
rc=$(webci bad-json push false invalid-json)
check "malformed API response fails closed" true "$([ "$rc" -ne 0 ] && echo true || echo false)"

# --- go-ci aggregate ---------------------------------------------------------------------------

# Execute the workflow's actual gate so skipped web work cannot accidentally fail a Go-only PR.
awk '
  /^  go-ci:$/ { job = 1; next }
  job && /^        run: \|$/ { script = 1; next }
  script { sub(/^          /, ""); print }
' "$here/../workflows/go-ci.yml" >"$work/aggregate.sh"
test -s "$work/aggregate.sh"
aggregate() { # NAME EVENT WEB WEB_RESULT [FAILED_JOB RESULT]
  local needs rc=0
  needs=$(jq -n --arg web "$3" --arg result "$4" --arg job "${5:-web-ci}" --arg other "${6:-$4}" '
    ["changes", "lint", "gen-check", "migrate", "test-shards", "test", "goldens", "stack", "etl-fixtures", "build", "web-ci"]
    | map({key: ., value: {result: "success"}}) | from_entries
    | .changes.outputs = {go: "true", web: $web}
    | .["web-ci"].result = $result | .[$job].result = $other')
  env GITHUB_EVENT_NAME="$2" NEEDS="$needs" bash -e "$work/aggregate.sh" >"$work/aggregate-$1.log" 2>&1 || rc=$?
  echo "$rc"
}
check "aggregate accepts skipped web on a Go-only PR" 0 "$(aggregate go-pr pull_request false skipped)"
check "aggregate accepts successful web on a push" 0 "$(aggregate push push true success)"
check "aggregate rejects failed web on a push" 1 "$(aggregate web-fail push true failure)"
check "aggregate rejects cancelled web on a PR" 1 "$(aggregate web-cancel pull_request true cancelled)"
check "aggregate rejects a failed shard despite green legacy gates" 1 "$(aggregate shard-fail pull_request false skipped test-shards failure)"
check "aggregate rejects failed classification" 1 "$(aggregate changes-fail pull_request false skipped changes failure)"

"$here/go-ci-test-shard-selftest.sh"
exit "$failed"
