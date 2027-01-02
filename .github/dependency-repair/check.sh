#!/usr/bin/env bash
# Run from the selected source snapshot with no model/publishing credentials.
set -euo pipefail
# Do not expose runner control channels to package scripts or tests.
unset GITHUB_OUTPUT GITHUB_ENV GITHUB_PATH GITHUB_STEP_SUMMARY GITHUB_STATE GH_TOKEN GITHUB_TOKEN OPENCODE_API_KEY DEPENDENCY_REPAIR_TOKEN ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_RESULTS_URL
suite_list="${1:?Select one or more supported checks}"
IFS=, read -ra suites <<< "$suite_list"
[[ "${#suites[@]}" -le 9 ]]
for suite in "${suites[@]}"; do
  case "$suite" in preflight|vitest-[1-8]) ;; *) echo "Unsupported check: $suite" >&2; exit 2 ;; esac
done
pnpm install --frozen-lockfile
for suite in "${suites[@]}"; do
  echo "Running $suite"
  if [[ "$suite" == preflight ]]; then
    pnpm exec vitest run scripts/ci-scope.test.ts scripts/ci-workflow.test.ts scripts/release-workflows.test.ts scripts/testing/verification-docs.test.ts scripts/testing/vitest-related.test.ts
    pnpm i18n:check
    pnpm check:brand
    node --test shared/product-compat.node-test.mjs
    pnpm check:model-literals
    pnpm check:server-starts
    pnpm check:child-env
    pnpm check:request-listeners
    pnpm typecheck
    pnpm lint
    pnpm check:electron
    pnpm exec vite build
  else
    shard="${suite#vitest-}"
    node --input-type=commonjs -e "require('electron')"
    pnpm exec vitest run --shard="$shard/8" --reporter=default
    if [[ "$shard" == 1 ]]; then
      pnpm broker:test
      pnpm test:electron
    fi
  fi
done
