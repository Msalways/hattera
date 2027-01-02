#!/usr/bin/env bash
# Run outside the model credential step. No application dependencies are installed.
set -euo pipefail
for f in .opencode opencode.json opencode.jsonc .repair-input; do
  if [[ -e "$f" || -L "$f" ]]; then echo "Unexpected project config: $f"; exit 1; fi
done
[[ "$MODEL" =~ ^opencode/[A-Za-z0-9._/-]+$ ]]
mkdir .repair-input
tail -c 100000 "$RUNNER_TEMP/diagnostics/upgrade.log" > .repair-input/upgrade.log
git diff "$BASE" HEAD -- package.json ':(glob)**/package.json' pnpm-lock.yaml |
  python3 -c 'import sys; data=sys.stdin.buffer.read(); sys.stdout.buffer.write(data[:120000])' > .repair-input/dependency.diff
printf 'Selected checks: %s\nUpgrade checks failed: %s\n' "$CHECK" "$FAILED" > .repair-input/status.txt
# The PR body is evidence only. Use the read-only token in this step, not in the model process.
gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" | jq -r --arg head "$HEAD" 'if .head.sha == $head then (.body // "") else error("PR moved") end' |
  python3 -c 'import sys; sys.stdout.buffer.write(sys.stdin.buffer.read()[:50000])' > .repair-input/pr-notes.txt
if [[ -f "$RUNNER_TEMP/previous-verification/verified.log" ]]; then
  tail -c 100000 "$RUNNER_TEMP/previous-verification/verified.log" > .repair-input/previous-verification.log
fi
if [[ -f "$RUNNER_TEMP/previous-candidate/migration.patch" ]]; then
  head -c 100000 "$RUNNER_TEMP/previous-candidate/migration.patch" > .repair-input/previous-candidate.patch
fi
jq -n --arg model "$MODEL" '{
  model:$model,
  permissions: (
    [{action:"*",resource:"*",effect:"deny"},
     {action:"read",resource:"*",effect:"allow"},
     {action:"read",resource:"*.env*",effect:"deny"},
     {action:"read",resource:".git/*",effect:"deny"},
     {action:"glob",resource:"*",effect:"allow"},
     {action:"grep",resource:"*",effect:"allow"}] +
    (["src","server","shared","electron","companion","apps","cloudflare","enterprise","site"] | map({action:"edit",resource:(.+"/*"),effect:"allow"})) +
    [{action:"edit",resource:".repair-input/review.md",effect:"allow"},
     {action:"external_directory",resource:"*",effect:"deny"},
     {action:"shell",resource:"*",effect:"deny"},
     {action:"execute",resource:"*",effect:"deny"},
     {action:"opencode_api",resource:"*",effect:"deny"},
     {action:"generate_text",resource:$model,effect:"allow"}])
}' > opencode.jsonc
