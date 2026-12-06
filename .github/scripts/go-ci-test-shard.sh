#!/usr/bin/env bash
# Run the existing sharder with CI's current timings without changing its local defaults.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 SHARD" >&2
  exit 2
fi

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$here/../../logitrack-api"
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/go-ci-test-shard.XXXXXX")
trap 'rm -rf "$work"' EXIT

# go:embed resolves weights.txt beside main.go; reuse the source with only that data replaced.
# shortcut: testshard is one source file; include added files here if the command is split.
cp tools/testshard/main.go "$work/main.go"
cp "$here/go-ci-test-weights.txt" "$work/weights.txt"
make test-shard SHARD="$1" SHARDS=6 TESTSHARD="go run \"$work/main.go\"" TESTFLAGS=-count=1
