#!/bin/bash
# SP-6 spike: worktree vs clone kind for a repo whose git dir is .pgit. Scratch only.
set -u
S="${1:?usage: sp-6-workspaces.sh <empty scratch folder>}"
mkdir -p "$S"; cd "$S" || exit 1; [ -z "$(ls -A)" ] || { echo "folder not empty" >&2; exit 1; }
G=/usr/bin/git; command -v git >/dev/null && G=$(command -v git)
# Owner identity the way pgit injects it (env, never repo config)
ID_ENV=(GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=Owner GIT_CONFIG_KEY_1=user.email GIT_CONFIG_VALUE_1=owner@personal.example)
step(){ echo; echo "### $*"; }
step "fixture: bare 'github' remote and a .pgit repo"
$G init -q --bare remote.git
$G init -q -b main repo && mv repo/.git repo/.pgit && echo .pgit >> repo/.pgit/info/exclude
R="$S/repo"; GD="$R/.pgit"
echo hello > repo/a.txt
env "${ID_ENV[@]}" GIT_DIR=$GD GIT_WORK_TREE=$R $G add -A
env "${ID_ENV[@]}" GIT_DIR=$GD GIT_WORK_TREE=$R $G commit -qm base
GIT_DIR=$GD $G remote add gh "$S/remote.git"
BASE=$(GIT_DIR=$GD $G rev-parse HEAD); echo base=$BASE
echo "repo config user.email: [$(GIT_DIR=$GD $G config --local --get user.email)]"
echo "plain git in main checkout sees a repo?"; (cd repo && $G rev-parse --git-dir 2>&1 | head -1)

step "WORKTREE kind: git --git-dir=R/.pgit worktree add -b slice-1 <root>/ws1 <base> (cwd outside repo)"
mkdir -p root
$G --git-dir=$GD worktree add -q -b slice-1 "$S/root/ws1" $BASE; echo exit=$?
echo ".git in worktree:"; ls -la root/ws1 | grep -E "\.git|\.pgit"; cat root/ws1/.git
echo "gitdir back-pointer:"; cat $GD/worktrees/ws1/gitdir
echo "worktree list:"; $G --git-dir=$GD worktree list
echo "rev-parse inside ws1:"; (cd root/ws1 && $G rev-parse --git-dir --git-common-dir --show-toplevel --abbrev-ref HEAD)
echo "main checkout status (should be clean, on main):"; GIT_DIR=$GD GIT_WORK_TREE=$R $G status -sb

step "commit in worktree with NO injected identity (what an engine's plain git does)"
(cd root/ws1 && echo e1 >> a.txt && $G commit -qam "engine commit" && $G log -1 --format='author=%an <%ae>')
step "commit in worktree with identity injected by env (how Hattera would spawn engines)"
(cd root/ws1 && echo e2 >> a.txt && env "${ID_ENV[@]}" $G commit -qam "env commit" && $G log -1 --format='author=%an <%ae>')
step "commit in worktree via git -c (how Hattera's own git runner would commit)"
(cd root/ws1 && echo e3 >> a.txt && $G -c user.name=Owner -c user.email=owner@personal.example commit -qam "dash-c commit" && $G log -1 --format='author=%an <%ae>')
echo "branch visible from main repo:"; GIT_DIR=$GD $G log --oneline main..slice-1

step "pgit wrapper inside the worktree"
(cd root/ws1 && command -v pgit >/dev/null && pgit status 2>&1 | head -2)

step "run refs: private refs in the common dir"
(cd root/ws1 && $G update-ref refs/hattera/runs/r1/start $BASE && $G update-ref refs/hattera/runs/r1/end HEAD)
GIT_DIR=$GD $G for-each-ref refs/hattera
echo "branches containing run ref only via branch slice-1:"; GIT_DIR=$GD $G branch --contains $(GIT_DIR=$GD $G rev-parse refs/hattera/runs/r1/end)
echo "push --mirror --dry-run (to scratch bare repo):"; GIT_DIR=$GD $G push --mirror --dry-run gh 2>&1 | grep -E "hattera|slice|main"
echo "push named branch --dry-run (the owner's way):"; (cd root/ws1 && env "${ID_ENV[@]}" $G push --dry-run gh slice-1 2>&1)

step "diff vs merge base incl. untracked + binary, using a temporary index (real index untouched)"
(cd root/ws1 && printf '\x00\x01\x02' > bin.dat && echo new > untracked.txt
 MB=$($G merge-base HEAD main); TMPI=$(mktemp "$S/idx.XXXX"); cp "$($G rev-parse --git-dir)/index" "$TMPI"
 GIT_INDEX_FILE=$TMPI $G add -A && GIT_INDEX_FILE=$TMPI $G diff --cached --stat $MB; GIT_INDEX_FILE=$TMPI $G diff --cached --numstat $MB; rm -f "$TMPI"
 echo "real index still shows untracked:"; $G status --porcelain)

step "remove: dirty worktree refused without --force"
$G --git-dir=$GD worktree remove "$S/root/ws1"; echo exit=$?
(cd root/ws1 && rm bin.dat untracked.txt)
step "remove clean but unmerged worktree: worktree remove works; branch -d refuses"
GIT_DIR=$GD $G update-ref refs/hattera/archive/ws1 slice-1
$G --git-dir=$GD worktree remove "$S/root/ws1"; echo worktree-remove-exit=$?
GIT_DIR=$GD $G branch -d slice-1; echo branch-d-exit=$?
echo "archive ref keeps commits:"; GIT_DIR=$GD $G log --oneline -1 refs/hattera/archive/ws1
GIT_DIR=$GD $G worktree list

step "worktree under a .git-less parent: plain git with cwd in a subfolder of ws"
$G --git-dir=$GD worktree add -q -b slice-2 "$S/root/ws2" $BASE
(mkdir -p root/ws2/sub && cd root/ws2/sub && $G rev-parse --show-toplevel)

step "CLONE kind: git clone --local R/.pgit <root>/c1, branch, commit, fetch back"
$G clone -q --local "$GD" root/c1; echo exit=$?
(cd root/c1 && $G remote -v | head -1; $G checkout -q -b slice-3 $BASE && echo c >> a.txt && env "${ID_ENV[@]}" $G commit -qam "clone commit" && $G log -1 --format='author=%an <%ae>')
echo "objects shared by hardlink? (link count of a pack/loose object)"; find root/c1/.git/objects -type f -name '*' | head -1 | xargs stat -f '%l %N'
echo "branch is NOT in main repo until fetched:"; GIT_DIR=$GD $G rev-parse --verify -q slice-3 || echo "absent"
GIT_DIR=$GD $G fetch -q "$S/root/c1" slice-3:slice-3 && GIT_DIR=$GD $G log --oneline -1 slice-3
echo "clone remote 'origin' points at .pgit path; push from clone --dry-run to origin:"; (cd root/c1 && $G push --dry-run origin slice-3 2>&1)
echo "run refs in a clone live only in the clone:"; (cd root/c1 && $G update-ref refs/hattera/runs/r3/start HEAD); GIT_DIR=$GD $G for-each-ref refs/hattera/runs/r3 | wc -l
du -sh root/c1/.git root/ws2 2>/dev/null
echo; echo DONE
