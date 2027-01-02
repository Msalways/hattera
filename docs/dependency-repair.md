# Automatic Dependabot migration repair

This workflow complements Dependabot and the existing required CI. It runs
after CI completes for a same-repository Dependabot PR, reviews the dependency
update even when CI passes, and can commit an independently verified migration
to **that same PR**. It never merges a PR, edits main, weakens the required CI
gate or grants the model repository write access.

## Setup (once, after PR review and merge)

In Settings → Secrets and variables → Actions, add:

| Secret / variable | Purpose |
| --- | --- |
| `DEPENDENCY_REPAIR_TOKEN` (secret) | Fine-grained GitHub PAT scoped only to this repository, Contents read/write and Pull requests read/write. Used only by the isolated publisher. |
| `OPENCODE_MODEL_PRIORITY` (optional variable) | JSON array of preferred model IDs, e.g. `["opencode/example-model"]`. Use real IDs from your catalog; unavailable or non-free models are ignored. |

No OpenCode account or API key is required. The public catalog can change;
free models can be region-limited, rate-limited or withdrawn.
The router rejects unknown prices, paid models, OpenCode Go subscriptions,
other connected providers, models without tool calling and undersized context.
It uses the public OpenCode model-list endpoint
(`https://opencode.ai/inference/v1/models`), not guessed model names. Candidates must also appear in the actual signed-out
`opencode models --standalone` list. Each model is checked again before its
attempt, then invoked via the official headless CLI using a fresh signed-out
profile. No paid fallback, separate
paid web search, or default model selection.

The publisher needs its own credential because a push by the default
`GITHUB_TOKEN` may not trigger ordinary CI automatically. A repository-scoped
installation token from a GitHub App can be used instead if its lifecycle is
managed separately. Never paste credentials in issues, PRs or model prompts.
If the publication secret is absent, the verified artifact is retained and no
branch or PR is changed. Do not widen the token's permissions if a push is
blocked by repository rules.

## Automatic and manual modes

- Automatic: `workflow_run` after the existing **CI** workflow completes for a
  Dependabot PR. The controller validates the source workflow/event, same
  repository, current head/base, mergeability, author, and manifest/lockfile-only
  diff. It ignores its own repaired PR's next CI completion (source files
  changed), so it cannot recursively repair its own commits.
- Manual: Actions → **Dependency repair** → Run workflow on the default
  branch. Select a PR number, Linux check, and routing strategy:
  `auto`, `fast`, `reasoning`, or `manual`. In manual mode enter an exact
  `opencode/provider-model-id` from the public free catalog. GitHub's
  dropdown is static; the actual model list is discovered when the run starts.
- Automatic always uses `auto`. A known major upgrade or unknown/grouped
  upgrade prefers reasoning-capable models; fast prefers non-reasoning models;
  all strategies use configured priorities, available context/output capacity,
  release date, and stable ID tie-breaking. These are capability heuristics,
  not measured speed, coding quality, or historical success rates.

## Repair cycle

The baseline and merge-candidate diagnostic jobs run on distinct Linux
runners, with no model or publisher credentials. The workflow freezes all
three base/head/merge commit IDs. If the base fails the selected check or cannot
be prepared, stop without model usage. A passing upgrade still gets
a migration review; a failing one needs a patch that passes independent tests.

For automatic CI failures, the controller selects the failed static preflight
and/or failed Ubuntu Vitest shards. Windows/macOS-only, packaging, eval or
deployment failures that have no reproducible Linux check require maintainer
review. Green CI uses preflight for baseline and candidate verification.

The router selects at most three **distinct** verified free models (one for
manual override). Each attempt gets a fresh agent checkout of the exact merge
candidate, bounded manifest/lockfile diff and PR release notes, diagnostic
logs, plus the prior candidate and verification log when available. The model
can read/edit only allowed source/test areas, cannot use shell or a write
token, and never installs application dependencies. Artifacts are from this
workflow only, not from the initiating workflow.

A fresh verifier reapplies each candidate under a trusted patch policy,
records the tree before executing code, and runs the same selected checks
without model or publishing credentials. A failed attempt advances to the next
available ranked model. No eligible models, no accepted result, or a red
baseline means no publication. A review-only result is accepted only when
the original diagnostic passed and a review report exists.

## Publishing and safety

The publisher re-applies the accepted patch using trusted control scripts,
compares the tree with the independent verifier's recorded tree, and rechecks
that the open Dependabot branch, base and head are still current. It constructs
a commit descending from the original PR head (incorporating the frozen base
if necessary), verifies ancestry and uses an exact expected-head lease for
a fast-forward-only branch update. No repository code or project hooks run
with the publishing credential. A stale branch or base aborts rather than
overwriting concurrent work. The same PR receives a review comment and full
CI runs normally. A review-only result receives a comment, no commit.

Dependabot generally stops automatically rebasing a PR after additional
commits are pushed. Do not opt into overwriting the migration with a
Dependabot rebase command unless you intend to discard it. Keep normal
branch protection, full CI and human approval in place.

This is an initial production-shaped implementation; it is not a substitute
for independent review. The patch policy rejects departures from allowed
source-file paths, deletions, symlinks, unusual modes, binaries, changes to
manifests/workflows/config/harnesses, and large changes. It cannot prove
assertions remain strong. The full Windows/macOS, packaging, smoke and eval
matrix must still pass on the updated PR. A repair on the original head is
limited to three distinct models per invocation, not an unbounded retry loop.
A manual rerun remains possible. Do not treat the review as approval to merge.

## Run artifacts

- `dependency-baseline`, `dependency-diagnostics`: check logs.
- `dependency-candidate-1`…`-3`: review and candidate patch (if any).
- `dependency-verification-1`…`-3`: independent check logs, including failures.

Only the selected passing candidate is considered for publication; earlier
candidate artifacts may be unverified or failed. The action summary and PR
comment identify the accepted result. Artifacts are retained for seven days.

## Test control scripts

```sh
node --test .github/dependency-repair/*.test.mjs
```

Tests exercise catalog filtering, routing, PR qualification, patch policy and
publication against disposable local Git repositories: no real credentials,
network, live app or user data. A GitHub-hosted end-to-end run with real free
model availability and the publishing token is still required after merge.
The public catalog does not guarantee a particular model is available in
all regions or has spare capacity. Free model providers may use submitted
code for training; use this workflow only for code you are permitted to share.
