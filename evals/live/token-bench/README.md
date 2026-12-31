# Token benchmark

An app, built and then changed by each setup. Every setup gets the same files and
the same two requests, and the same hidden checks score the result. What is
compared is tokens, per model. A price is only given beside them.

| Job | What it is |
|---|---|
| `trip` | A trip-expense splitter: four small modules that lean on each other |
| `notebook` | A team notebook: seven modules that do not know each other, and a server that joins them |

A team's work shows in `notebook`. In `trip` a new chat for a piece can cost more
than the piece. Each job's spec, change and checks are in `jobs/<job>`.

| Setup | Who does the work |
|---|---|
| A | Claude Code alone, as the owner has it set up |
| B | Hattera, one bot, routing off |
| C | Hattera team (Chief, Builder, Verifier), routing off |
| D | The same team, routing on, Claude models only |
| E | The same team, routing on, Claude, Codex and OpenCode's free models |

**It is live: it uses the owner's plans.** Setups B to E start a Hattera server
of their own, in a temporary folder with its own data and ports. Only a person
may allow that on their own computer: see
[docs/ci.md](../../../docs/ci.md#tests-and-scripts-that-start-a-server).

    node evals/live/token-bench/claude-alone.ts <label> <job>      # A, no server
    node evals/live/token-bench/bench.ts <label> <job> <setups>    # such as: team notebook CD
    node evals/live/token-bench/bench.ts before notebook BCD BCD   # two rounds

Results go to `evals/reports/runs/token-bench/` (not in git): a line per run in
`results.jsonl`, the finished apps, each server's log and its databases.

In setups C to E each bot has instructions for its role, and in D and E Haiku 5.5
stands at "very easy" (`ROLES` and `CLAUDE_LEVELS` in `hattera.ts`). A round is
compared only with one run on the same setup. The results of 29 December are from
before that: their bots had a title and nothing more, and Haiku stood at "easy".

## Results

### 30 and 31 December 2026: checks at the work's own level

`notebook`, the routed team (D), Windows 11. "Old" is commit `cff34f43d`. "New"
is `05da382a6`: a check gets the level of the work it checks, open points are
settled before the work starts, and a recheck looks at the fix.

| Build and change together | New, 1 | New, 2 | Old, 1 | Old, 2 |
|---|---|---|---|---|
| Hidden checks | 27/27, 37/37 | 27/27, 37/37 | 27/27, 37/37 | 27/27, 37/37 |
| Requests to a model | 92 | 47 | 57 | 57 |
| Processed | 885,781 | 591,266 | 513,236 | 545,444 |
| Read again | 5,402,875 | 2,731,127 | 3,288,782 | 3,249,743 |
| Written | 259,306 | 190,728 | 145,668 | 152,337 |
| **All tokens** | **6,547,962** | **3,513,121** | **3,947,686** | **3,947,524** |
| of which Sonnet 5.6 | 2,111,256 | 980,418 | 2,474,862 | 2,800,188 |
| of which Opus 5.6 | 4,436,706 | 2,532,703 | 1,472,824 | 1,147,336 |
| At list prices | $11.49 | $8.61 | $5.55 | $5.58 |

- **New does not use fewer tokens than old yet:** 5.03M on average against 3.95M.
  Without the two extra jobs of its first run it would be about 3.5M in both.
  They came from two harmless notes of a check. A change made since is meant to
  stop that, and no run includes it.
- **Every check now has the level of the work.** In the old runs Sonnet did the
  checks of work that was rated for Opus. In the new ones Opus did every check.
- **New costs more at list prices,** because Opus does more of the work. Prices
  are Anthropic's of 31 December 2026, with the cache kept for an hour.
- The lead rated the same first job "hard" in some runs and "normal" in others,
  in both versions. Opus then builds it, at more than twice the price.
- Two more old runs are left out: one was cut short by the plan's limit (3.20M),
  one ended with its last check still waiting (5.78M). Both passed all checks.
- None of these runs includes what came after `05da382a6`: the change to review
  notes, the shorter tool lists, and work that stays in the levels.

**The merge, tried harder.** The hidden checks are passed by every setup, so they
cannot tell which finished app is better. The reviews kept finding faults in one
place, merging two people's edits, so each finished app got the same 124,096
generated merges. Every line in them is different, so a line that vanished or came
twice shows.

| Finished app | Silently wrong merges |
|---|---|
| New, both runs | 0 |
| Old, both runs | 0 |
| Claude Code alone (A), 29 December | 0 |
| Routing off (C), 29 December | 0 |
| Routing on (D), 29 December | 45, a removed line that came back |

### 29 December 2026

Windows 11, one run of each. All of it is from before the fixes in
[prompt-cache.md](../../../docs/verification/prompt-cache.md).

**`notebook`, a team with routing off (C) and on (D):**

| Build and change together | C | D |
|---|---|---|
| Hidden checks | 27/27, 37/37 | 27/27, 37/37 |
| Requests to a model | 108 | 104 |
| Processed | 636,858 | 748,769 |
| Read again | 9,901,513 | 5,687,753 |
| Written | 213,290 | 200,045 |
| All tokens | 10,751,661 | 6,636,567 |
| Average request | about 98,000 | about 62,000 |

| D, by model | Requests | Processed | Read again | Written |
|---|---|---|---|---|
| Haiku 5.5 (easy) | 30 | 143,736 | 1,449,627 | 34,522 |
| Sonnet 5.6 (normal, and the Chief) | 46 | 325,284 | 2,736,067 | 91,244 |
| Opus 5.6 (hard) | 28 | 279,749 | 1,502,059 | 74,279 |

D's ten jobs, in order, with the model Hattera picked. The Chief ran on Sonnet.

| Job | Model | Outcome |
|---|---|---|
| Build the app | Sonnet | done, 51 tests |
| Review | Opus | passed, three small findings |
| Fix those | Haiku | done |
| Review | Sonnet | passed |
| Build the change | Sonnet | done, 63 tests |
| Review | Opus | **two defects**, one duplicates a line in a merge |
| Fix | Opus | done, 67 tests |
| Review | Haiku | **the duplicate still happens** with repeated lines |
| Fix | Opus | done, 70 tests |
| Review | Haiku | passed |

- D processed 18% more new text and read 43% less again. Its chats are shorter:
  each piece of work starts in a new one, and Hattera passes reviews on itself.
- **By list price D comes to 11 to 16% more than C.** Per token Opus 5.6 costs
  twice as much as Sonnet 5.6, and Haiku 5.5 a tenth or less. Opus is 28% of
  D's tokens and about 61% of its price. The range is for text stored in the
  cache for five minutes or for an hour. A plan's own limits may count otherwise.
- Whether the choice of models saved anything is not known. That takes a run
  of D with Sonnet at every level.
- About 2.45M of D's tokens went to doing the change again and reviewing it again.
- Time is not compared. C waited 15 minutes on a permission request nobody
  answered (55 minutes in all), and D 28 minutes on the share of the plan
  Hattera keeps for the lead (65 minutes in all).

**`trip`, Claude Code alone (A) and the routed team (D), older request text:**

| Build and change together | A | D |
|---|---|---|
| Hidden checks | 16/16, 22/22 | 16/16, 22/22 |
| Requests to a model | 13 | 85 |
| All tokens | 0.74M | 4.08M |

**`notebook`, Claude Code alone (A), Sonnet 5.6, next to the teams:**

| Build and change together | A | C | D |
|---|---|---|---|
| Hidden checks | 27/27, 37/37 | 27/27, 37/37 | 27/27, 37/37 |
| Requests to a model | 11 | 108 | 104 |
| Processed | 93,045 | 636,858 | 748,769 |
| Read again | 717,208 | 9,901,513 | 5,687,753 |
| Written | 55,675 | 213,290 | 200,045 |
| All tokens | 865,928 | 10,751,661 | 6,636,567 |

D's run of `trip` ended with two checks still waiting, which the benchmark did not
count as open work then, so its real figure is higher.

One chat uses far fewer tokens than a team on apps of this size: D used 7.7 times
as many as A here, and 5.5 times as many on `trip`.

The hidden checks do not cover the two defects D's first review of the change
found. Tried afterwards on the three finished apps:

| Case | A | C | D |
|---|---|---|---|
| Both sides add the same line, one also edits the line next to it: the line is in the merge once | **no, twice, and no conflict reported** | yes | yes |
| The same with a blank or repeated line in the page (the second review's case) | **no** | yes | yes |
| `ROUND(1.1*3, 15)` is 3.3 | **no** | yes | yes |

These cases come from D's own reviews, so they favour D, and this is one run of
each. They show what a review can catch, not how often it does.

B and E have not been run at all.

## Reading the numbers

- **Processed** is input the engine had to work through: new text, and text
  stored in its cache. **Read again** came from the cache. **Written** is output.
- Claude and Codex count text differently, so their tokens are not added up or
  compared with each other.
- The second request comes 11 minutes after the first has ended. By then a
  bot's process is closed (after 10 quiet minutes) and has to start again, while
  the engine's cache still holds. That is where text sent again shows.
- Two runs work at a time and share the computer, so seconds are a rough guide.
  Runs of one setup never overlap: they could read what the other stored.
- A team is told who builds and who checks. How many pieces to hand over is the
  lead's choice. The first rows, labelled `pilot`, are of an older text that asked
  the lead to split the work by difficulty: do not compare them with later ones.
- Two runs of the same setup differ. A difference between setups counts only
  when it is larger than that.
- Routed work ends in a copy Hattera merged, not in the project's folder. The
  checks score that copy, and the benchmark then merges it, as the owner would.
- On Windows Hattera has no sandbox for a project's commands. The benchmark
  turns the project's sandbox off there, or no check of Hattera's would run.
- Claude Code's small helper calls are not in its logs, so they are not counted.
