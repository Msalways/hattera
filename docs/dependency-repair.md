# Manually repair a Dependabot upgrade

This pilot complements Dependabot and the existing CI gate. It does not write to
any branch, open/merge a PR, change required checks, automate releases or run on
arbitrary pull requests. Keep it manual until an end-to-end run proves it works.

## Setup

1. After this workflow is reviewed and merged to the default branch, go to
   Settings → Secrets and variables → Actions → Variables and configure
   `OPENCODE_MODEL` as an exact OpenCode V2 provider/model ID you have verified
   to be free and available to the runner. Use `opencode models` to check your
   available models. The pilot pins CLI 2.7.0.
2. If your selected OpenCode Console model requires authentication, add
   `OPENCODE_API_KEY` as an Actions secret. Use a dedicated, revocable credential.
   Only the propose step receives it; baseline, diagnosis and verification do
   not. Free model availability, auth requirements and quotas can change. The
   workflow cannot enforce the provider's pricing, so verify the selected model,
   configure a zero spending limit if supported, and avoid paid fallback.
3. Go to Actions → Dependency repair (manual) → Run workflow. Choose the default
   branch, the number of an open, mergeable Dependabot PR targeting that branch,
   and the matching failed Linux check (`preflight` or `vitest-1`…`vitest-8`).

The workflow freezes the base, PR head, and merge-candidate commit. It rejects
non-Dependabot, fork, conflicting, already repaired (source-changing), and
non-manifest/lockfile PRs. It independently runs the selected checks on the base
and exact merge candidate. Any baseline failure or setup failure stops the
pilot before a model call. If the upgrade check passes, the workflow stops
without proposing code. This is deliberate: a passing major upgrade still
needs human review of its breaking changes.

If the failure reproduces only on the upgrade, OpenCode receives the manifest
diff and the last 100 KB of the failing log. It has read/edit tools and limited
web research, not shell, external directory access, or a GitHub write token.
Application dependencies are not installed or executed in its job. It may edit
application source and tests, but the independently enforced patch policy
rejects changes outside approved source directories, deletions, symlinks,
binary files, test configuration, fixture/harness directories, manifests, and
CI files. A separate verifier re-applies the candidate and runs the same check
on a fresh runner with no model key. The policy is a guardrail, not a substitute
for human review; it cannot prove that test assertions remain strong.

## Review the result

- `dependency-baseline` and `dependency-diagnostics`: logs of the selected checks.
- `dependency-candidate`: unverified patch and exact commit IDs (never merge it
  blindly).
- `dependency-verification-log`: independent validation log.
- `dependency-verified-patch`: patch and commit IDs, published only when the
  selected check passes.

On a successful run, inspect the patch and `commits.txt`. Fetch the Dependabot
PR's merge ref and verify its SHA matches the recorded MERGE. If it moved,
rerun the pilot rather than applying a stale patch. From that exact commit,
create a **new** branch, apply the reviewed patch with `git apply --check` and
`git apply`, commit, push, and open a PR against main. The original Dependabot
branch remains untouched. Full CI must pass on the resulting PR before merge.

The pilot makes one bounded repair attempt per manual run. Linux preflight
reproduces the static commands except GitHub-specific scope selection; a
selected Linux Vitest shard reproduces its full test run, including broker and
Electron unit tests for shard 1. It does not emulate the Windows/macOS matrix,
smokes, evals, or deployment checks. It cannot resolve merge conflicts,
install-only migrations requiring lockfile changes, or major changes to
configuration/harnesses. Those require a maintainer. Follow Hattera's
verification guidance for any runtime behavior change.

Local patch-policy tests:

```sh
node --test .github/dependency-repair/validate-patch.test.mjs
```

Once this manual pilot is proven, a follow-up can trigger from failed CI, cap
repair attempts, deduplicate by PR/head SHA, and publish reviewed fixes using
a separate restricted publisher. Do not grant the model branch write access.
