# SP-6 (workspaces). Workspace kind for repos whose git dir is `.pgit`

Spike for phase-2 open point 2 and P2-19 (not the `SP-6-sqlite-vec.md` knowledge spike, which reused the number).
Date: 2026-12-16. git 2.51.0, macOS (Darwin 27.2), arm64. Lane W.

Method: throwaway repositories created under the session scratch folder with the plain `git` binary. A bare repository stands in for GitHub; a fixture repository is made with `git init`, then `.git` is renamed to `.pgit` and `.pgit` added to `info/exclude`, the same recipe the owner's clones use. The owner identity is injected the way the `pgit` wrapper does it (`GIT_CONFIG_COUNT` environment variables, never repo config). No real repository was touched; no worktree of any owner repository was made; nothing was pushed (pushes are `--dry-run` against the scratch bare repository). The script is `docs/spikes/sp-6-workspaces.sh` in the hattera repo.

## Verdict

**Worktree kind (`git_worktree`) is the default; a clone kind is not needed now.** `git --git-dir=<repo>/.pgit worktree add -b <branch> <root>/<project>/<id> <base_sha>` works from any current folder, leaves the main checkout untouched, and the branch, commits and private refs land in the one shared object store, so the owner pushes a slice branch from the main checkout with `pgit push` as today.

Three things P2-17 and P2-19 must build in, or the worktree kind is wrong:

1. **Identity is never in the repo.** The owner's repos have no `user.name` or `user.email` in `.pgit/config`; `pgit` injects the personal identity through the environment. A plain `git commit` inside a worktree (what an engine does) used the **global** identity, which on this Mac is the owner's work address. So Hattera must pass the identity itself: `-c user.name=... -c user.email=...` on its own git calls, and `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` in the environment of every engine process it starts in a workspace (and the SV-05 terminal there). Both were checked and give the right author. The value comes from the project component record (P2-17: an optional commit identity, name and email, set at registration); with none set, the kind refuses to create a writer workspace instead of falling back to the global identity.
2. **The worktree has a `.git` file, not `.pgit`.** That is what lets engines run plain git inside it. It also means the `pgit` wrapper refuses to work there (it needs a `.pgit` folder under the personal root), so owner commands for a workspace go through Hattera or plain git with the injected identity, and pushes go from the main checkout with `pgit`.
3. **`git worktree list` names the main worktree wrongly** (it prints `<repo>/.pgit` as the main worktree's path, because the git dir is not called `.git` and there is no `core.worktree`). Code must find workspaces by their own path and never treat the first `worktree list` entry as the main checkout.

## Results

| Check | Worktree kind | Clone kind (`git clone --local <repo>/.pgit`) |
|---|---|---|
| Create from a cwd outside the repo | works; `.git` file points at `<repo>/.pgit/worktrees/<id>`; back pointer is the worktree's `.git` | works; `origin` is the `.pgit` path; objects hard-linked (link count 2), 192 KB `.git` for a tiny repo against 8 KB for a worktree |
| Main checkout after create | clean, still on `main`; `.pgit/config` unchanged | untouched |
| Plain git inside, from a subfolder | finds the worktree (`--show-toplevel` correct) | finds the clone |
| Commit identity, nothing injected | **global identity** (work address) | same problem |
| Commit identity, env or `-c` injected | correct personal identity | correct |
| Branch visible from the main repo | at once, shared refs | only after `git fetch <clone> branch:branch` |
| Branch already in a worktree | main checkout refuses to check it out ("already used by worktree") | no protection |
| Private run refs `refs/hattera/runs/<id>/start` and `/end` | written in the common dir; on no branch | live only in the clone; lost on removal unless fetched |
| `push --mirror --dry-run` | **includes `refs/hattera/*`**; a named branch push (the owner's way) does not | n/a |
| Diff against merge base, untracked and binary files | temporary index (`GIT_INDEX_FILE` copy, `add -A`, `diff --cached --stat/--numstat <merge-base>`) lists the binary (`-`/`-`) and the untracked file; the real index is untouched | same method works |
| Remove dirty | `worktree remove` refuses without `--force` (exit 128) | `rm` has no guard; Hattera would write its own |
| Remove clean but unmerged | `worktree remove` succeeds, `branch -d` refuses (not fully merged); an archive ref keeps the commits | Hattera would check unmerged commits itself |
| `worktree prune`, `gc` inside | live worktrees kept; gc fine | n/a |

## Consequences for the plan

- **P2-17**: add an optional commit identity (name and email) to the project component; P2-19 reads it. No absolute path, so the path rule still holds.
- **P2-19**: kind string `git_worktree`. All git calls through one runner with an explicit `--git-dir` (no shell strings) that adds the identity with `-c`. Diffs use a temporary index. Remove: `worktree remove` without `--force` first; then `branch -d` (never `-D`), keeping the workspace as `kept` with the reason if either refuses; archive ref written before.
- **P2-19 acceptance "push --mirror shows none of the run refs"** cannot hold as written: a mirror push sends every ref. Keep the alternative the plan already allows ("or the refspec excludes them"): Hattera never pushes, the owner pushes named branches, and the docs say not to mirror-push a repo Hattera works in.
- **P2-20**: engine processes and the workspace terminal get the identity environment; a missing identity is a setup error, not a silent fallback.
- **Clone kind** stays available as a pack string if a future repo cannot use worktrees (for example a tool that rejects a `.git` file); it is not built in phase 2. Its costs: fetch-back step, no branch lock, run refs lost on removal, larger disk use.

## Not verified

- Windows (`core.longpaths`, locked files) and repos with submodules, LFS or hooks.
- A real GitHub push from the main checkout after a worktree commit (only `--dry-run` to a local bare repo; the branch and objects are the same ones `pgit push` already sends).
- Engines' own git behaviour beyond plain `git` (for example an engine that refuses a `.git` file).
