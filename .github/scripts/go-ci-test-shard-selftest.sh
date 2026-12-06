#!/usr/bin/env bash
# Exercise the real wrapper and Makefile with a stub Go command; no Docker or Go installation needed.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/go-ci-test-shard-selftest.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/runner temp"

cat >"$work/bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  run)
    [ "$#" -eq 6 ] && [ "$3" = -shard ] && [ "$4" = 2 ] && [ "$5" = -of ] && [ "$6" = 6 ]
    cmp "$2" "$SHARD_SELFTEST_ROOT/logitrack-api/tools/testshard/main.go"
    cmp "$(dirname "$2")/weights.txt" "$SHARD_SELFTEST_ROOT/.github/scripts/go-ci-test-weights.txt"
    dirname "$2" >"$SHARD_SELFTEST_WORK/sharder-dir"
    if [ "$SHARD_SELFTEST_MODE" = shard-failure ]; then exit 9; fi
    printf '%s\n' example.test/first example.test/second
    ;;
  test)
    [ "$*" = 'test -race -tags=integration -timeout=20m -count=1 example.test/first example.test/second' ]
    touch "$SHARD_SELFTEST_WORK/test-ran"
    if [ "$SHARD_SELFTEST_MODE" = test-failure ]; then exit 7; fi
    ;;
  *) echo "unexpected go command: $*" >&2; exit 2 ;;
esac
EOF
chmod +x "$work/bin/go"

export PATH="$work/bin:$PATH" RUNNER_TEMP="$work/runner temp" DOCKER_HOST=unix:///unused
export SHARD_SELFTEST_WORK="$work" SHARD_SELFTEST_ROOT="$here/../.."
for mode in success shard-failure test-failure; do
  rm -f "$work/sharder-dir" "$work/test-ran"
  rc=0
  SHARD_SELFTEST_MODE=$mode "$here/go-ci-test-shard.sh" 2 >"$work/output" 2>&1 || rc=$?
  if [ "$mode" = success ]; then
    [ "$rc" -eq 0 ] || { cat "$work/output"; exit 1; }
  else
    [ "$rc" -ne 0 ] || { echo "$mode unexpectedly succeeded" >&2; exit 1; }
  fi
  test ! -d "$(cat "$work/sharder-dir")"
  if [ "$mode" = shard-failure ]; then test ! -e "$work/test-ran"; else test -f "$work/test-ran"; fi
  echo "ok   test shard $mode preserves flags and cleans temporary files"
done

rc=0
"$here/go-ci-test-shard.sh" >"$work/output" 2>&1 || rc=$?
[ "$rc" -eq 2 ]
echo "ok   test shard requires a shard index"
