#!/usr/bin/env bash
# A fresh runner executes only trusted control code; never run model/PR code.
set -euo pipefail
if [[ -z "${GH_TOKEN:-}" ]]; then
  echo "No DEPENDENCY_REPAIR_TOKEN configured. Verified output remains available as an artifact; no publication." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
[[ "$BRANCH" == dependabot/* && "$PR" =~ ^[1-9][0-9]*$ ]]
git check-ref-format "refs/heads/$BRANCH"
info=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR")
jq -e --arg repo "$GITHUB_REPOSITORY" --arg branch "$BRANCH" --arg head "$HEAD" --arg base "$BASE" --arg merge "$MERGE" '
  .state == "open" and .user.login == "dependabot[bot]" and
  .head.repo.full_name == $repo and .base.repo.full_name == $repo and
  .head.ref == $branch and .head.sha == $head and .base.sha == $base and
  .merge_commit_sha == $merge and .mergeable == true
' <<< "$info" >/dev/null || { echo "PR moved, conflicted or closed; refusing stale publication"; exit 1; }
default_branch=$(jq -r '.base.ref' <<< "$info")
current_base=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/$default_branch" --jq .object.sha)
test "$current_base" = "$BASE" || { echo "Base branch moved; refusing stale publication"; exit 1; }
if [[ "$KIND" == patch ]]; then
  # Apply the independently verified tree to the original head, incorporating
  # the frozen base as a second parent. This is a fast-forward of the bot branch.
  tree=$(git write-tree)
  test "$tree" = "$VERIFIED_TREE"
  export GIT_AUTHOR_NAME="Hattera dependency repair" GIT_AUTHOR_EMAIL="dependency-repair@users.noreply.github.com"
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
  parents=(-p "$HEAD")
  if ! git merge-base --is-ancestor "$BASE" "$HEAD"; then parents+=(-p "$BASE"); fi
  new=$(git -c commit.gpgsign=false commit-tree "$tree" "${parents[@]}" -m "fix(deps): migrate code for verified dependency upgrade")
  git merge-base --is-ancestor "$HEAD" "$new"
  # Exact expected-head lease plus the ancestor test ensures fast-forward only.
  # No credentials are persisted and no repo hooks execute.
  GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c 'credential.helper=!gh auth git-credential' -c core.hooksPath=/dev/null \
    push --force-with-lease="refs/heads/$BRANCH:$HEAD" origin "$new:refs/heads/$BRANCH"
  echo "Published verified migration commit $new to the original Dependabot PR. Full CI is required." >> "$GITHUB_STEP_SUMMARY"
elif [[ "$KIND" != review ]]; then
  echo "Invalid accepted result"; exit 1
fi

# Treat model text as inert quoted evidence. Do not allow mention/HTML/Markdown injection.
report="$RUNNER_TEMP/result/review.md"
body="$RUNNER_TEMP/dependency-review-comment.txt"
{
  echo "### Dependency migration review"
  if [[ "$KIND" == patch ]]; then
    echo "A verified migration patch was committed to this PR (selected checks: `$CHECK`). Full CI must pass before merging."
  else
    echo "The selected checks passed and the agent proposed no source changes. Human review is still required."
  fi
  echo
  echo "Model: `$MODEL`"
  echo
  echo "Workflow: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
  echo
  python3 - "$report" <<'PY2'
import sys
from pathlib import Path
p=Path(sys.argv[1])
if p.is_file() and not p.is_symlink():
    s=p.read_text(errors="replace")[:5000].replace("@","＠")
    s="".join(c for c in s if c in "\n\t" or c.isprintable())
    print("\n".join("    "+line for line in s.splitlines()))
PY2
} > "$body"
gh pr comment "$PR" --repo "$GITHUB_REPOSITORY" --body-file "$body"
