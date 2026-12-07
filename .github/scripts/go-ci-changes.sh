#!/usr/bin/env bash
# Classify go-ci jobs; the workflow always starts so required checks report.
# Only PRs are narrowed; every mv-go push runs everything. Shared contracts and files read across
# the Go/web boundary run both suites. Unknown or unavailable comparisons run both suites too.
set -euo pipefail

go=true web=true ci_yml=false
emit() {
  printf 'go=%s\nweb=%s\nci_yml=%s\n' "$go" "$web" "$ci_yml" >> "$GITHUB_OUTPUT"
  echo "go=$go web=$web ci_yml=$ci_yml: $1"
}

if [ "$GITHUB_EVENT_NAME" = push ]; then
  emit "push ($GITHUB_REF): every job runs"
  exit 0
fi
if [ "$GITHUB_EVENT_NAME" != pull_request ] || [ -z "${BASE_SHA:-}" ] || [ -z "${HEAD_SHA:-}" ]; then
  emit "no comparable PR range"
  exit 0
fi

files=$(mktemp)
trap 'rm -f "$files"' EXIT
# Disable rename detection so both a removed input and its new path are classified. NULs keep
# spaces/newlines and Git's quoted filenames from hiding a path. A failed diff must not skip CI.
if ! git diff --name-only --no-renames -z "$BASE_SHA...$HEAD_SHA" > "$files"; then
  emit "comparison unavailable; running everything"
  exit 0
fi

go=false web=false
while IFS= read -r -d '' file; do
  if [ "$file" = .github/workflows/ci.yml ]; then ci_yml=true; fi
  case "$file" in
    .github/*|.gitignore|.gitattributes|developer-spec.md|shared-docs/schemas/*|shared-docs/specs/mv-go/*|\
    go.mod|go.sum|go.work|go.work.sum|Makefile|api/*|migrations/*|\
    logitrack-api/go.mod|logitrack-api/go.sum|logitrack-api/Makefile|logitrack-api/api/*|logitrack-api/migrations/*|\
    logitrack-api/testdata/golden/*|logitrack-api/internal/security/feed.go|\
    package.json|pnpm-lock.yaml|pnpm-workspace.yaml|.npmrc|patches/*|shared-docs/package.json|\
    logitrack-web/app/app/*|logitrack-web/lib/capabilities.ts|logitrack-web/public/fonts/*|logitrack-web/Dockerfile)
      go=true web=true ;;
    # This README is asserted by deploy/vm's tests; fixtures may also contain Markdown.
    logitrack-api/deploy/vm/README.md|logitrack-api/*/testdata/*) go=true ;;
    # Cover every ci.yml push/PR filter, including documentation under these directories.
    logitrack-web/*|shared-docs/*) web=true ;;
    # Documentation outside explicit contracts/fixtures above is not a build input.
    *.md) ;;
    logitrack-api/*) go=true ;;
    logitrack-mobile/*|logitrack-firmware/*|.agent/*|.agents/*|.claude/*|.cursor/*) ;;
    *) go=true web=true ;;
  esac
done < "$files"
emit "$BASE_SHA...$HEAD_SHA"
