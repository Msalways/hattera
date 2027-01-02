#!/usr/bin/env bash
# Run from the selected Hattera checkout, without model/authentication secrets.
set -euo pipefail
suite="${1:?Select preflight or vitest-1 through vitest-8}"
case "$suite" in
  preflight|vitest-[1-8]) ;;
  *) echo "Unsupported check: $suite" >&2; exit 2 ;;
esac

pnpm install --frozen-lockfile
if [[ "$suite" == preflight ]]; then
  # Same static gate commands as ci.yml (except GitHub-specific scope selection).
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
