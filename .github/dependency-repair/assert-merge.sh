#!/usr/bin/env bash
set -euo pipefail
test "$(git rev-parse HEAD)" = "$MERGE"
test "$(git rev-parse HEAD^1)" = "$BASE"
test "$(git rev-parse HEAD^2)" = "$HEAD"
git diff --name-status --no-renames -z "$BASE" HEAD |
  python3 -c 'import sys,re; a=sys.stdin.buffer.read().split(b"\0"); assert a[-1]==b""; a=a[:-1]; assert a and len(a)%2==0; assert all(a[i]==b"M" and (a[i+1]==b"pnpm-lock.yaml" or re.search(rb"(^|/)package\.json$",a[i+1])) for i in range(0,len(a),2)), "Unexpected merge-candidate changes"'
