# Team work: from hand over to merge

A lead bot hands a piece of work to another bot. Hattera gives it a place to work, runs the project's tests on the result, has it reviewed when the risk asks for it, sends faults back, merges what passed and tells the lead once. Hattera does the steps in between itself, so the lead does not spend its own long conversation on them.

**Off by default.** It comes with model routing: **Settings, Model routing**, for everyone or for one team. See [Routing](routing.md) for how the model is picked.

```mermaid
flowchart TB
    lead["Lead<br/>brief, difficulty, risk"] --> run["Run in its own<br/>thread and worktree"]
    run --> checks["Project tests on<br/>the commit"]
    checks -->|"failed"| run
    checks -->|"passed or unchecked"| risk{"Does the risk<br/>ask for a review?"}
    risk -->|"yes"| review["<b>Review</b><br/>by another bot"]
    risk -->|"no"| report["One report<br/>to the lead"]
    review -->|"passed"| report
    review -->|"blocking finding"| fix["<b>Rework</b><br/>same chat first"]
    fix --> checks
    review -->|"no rework left"| report
    report -->|"lead redoes it"| run
    report -->|"lead merges"| merge["Merge, then tests again"]
    classDef accent stroke:#c2453b,stroke-width:2px
    class review,fix accent
```

## Step by step

1. **The lead writes a brief.** It needs a title, a goal and how to tell that it is done. It can add scope, files and decisions already taken. The lead also says how hard the work is and how risky. Low and high risk need a one-line reason. [`server/routing/delegate.ts`](../../server/routing/delegate.ts)

2. **Hattera checks the risk.** The owner can mark areas of a project as risky. When the brief or the finished change touches one, Hattera raises the risk. It never lowers it, and the worker cannot set it. [`server/routing/risk.ts`](../../server/routing/risk.ts)

3. **The run starts.** Hattera picks a bot of the role that has room, and the model. When the lead asked for a work copy, the run gets a git worktree on its own branch. Otherwise it works where its bot works, and the result says that it was not isolated. A run that continues or fixes another one stays in that one's project. [`server/routing/delegate-internal.ts`](../../server/routing/delegate-internal.ts), [`server/workspaces/delegated.ts`](../../server/workspaces/delegated.ts), [`server/routing/run-project.ts`](../../server/routing/run-project.ts)

4. **The worker hands in a result:** done, partial, blocked, too big or failed. A worker cannot hand its work on to others. Once the result is taken, Hattera asks the engine to end the turn. [`server/routing/hand-in.ts`](../../server/routing/hand-in.ts)

5. **The project's tests run on the commit.** "Done" in a work copy is taken only when everything is committed and the tests pass there. A pass belongs to that commit and no other. A project without a test command gives the state *unchecked*, which is not a pass. [`server/workspaces/check-gate.ts`](../../server/workspaces/check-gate.ts), [`server/workspaces/check-state.ts`](../../server/workspaces/check-state.ts)

6. **The risk decides about a review.**

   | Risk | Review | Rework rounds | Another bot as reviewer |
   | --- | --- | --- | --- |
   | low | none, except a sample | as normal, when sampled | preferred |
   | normal | when files in a work copy changed | 1 | preferred |
   | high | always | 2 | required |

   The policy is fixed on the run when it starts ([`shared/routing.ts`](../../shared/routing.ts)). The sample is 1 in 10 by default, and the owner can change it ([`server/routing/sampling.ts`](../../server/routing/sampling.ts)). For easy work of normal risk whose tests passed and whose whole change fits in the report, the lead can be the reader. The same share of that work still goes to another bot.

7. **Another bot reviews.** It gets a brief made from the records and a throwaway checkout of the exact commit. A finding is blocking or minor, and names the line of the brief it breaks. Hattera checks that the quoted line is really there. The review passes only when no blocking finding is open. The reviewer's model comes from the work's level or above, and from normal at least; only when nothing there can do it does Hattera look lower. Another maker's model goes first. A bot that helped make the work never reviews it, and the result says whether another bot and another model looked. [`server/routing/review-chain.ts`](../../server/routing/review-chain.ts), [`server/routing/review-start.ts`](../../server/routing/review-start.ts), [`server/routing/independence.ts`](../../server/routing/independence.ts)

8. **The bot that did the work fixes it first, in the same chat.** It knows the files already. This needs the same bot, model and work copy, and a thread that no later run has used. Otherwise the fix starts in a new thread. [`server/routing/rework-route.ts`](../../server/routing/rework-route.ts)

9. **A second failed check moves the work up.** It goes to the nearest level above with a model that can run, else to another model beside it, else it stays. At high risk this is the second rework round. At normal risk there is one round, so the review ends as blocked and the move happens when the lead hands the work out again. After three failed checks in a row on one job (more when the policy has more rounds), the lead has to decide how it goes on. [`server/routing/work-so-far.ts`](../../server/routing/work-so-far.ts)

10. **The lead hears once.** The report holds the result, the checks and the review. A small change is included whole: up to 3,000 bytes and 150 lines. A result that needs no decision waits until the last of the lead's running jobs ends; a failure or an open question wakes the lead at once. The person sees every message. The engines are given only the newest full report of a job. [`server/job-reports.ts`](../../server/job-reports.ts), [`server/workspaces/work-shown.ts`](../../server/workspaces/work-shown.ts)

11. **Hattera merges when the lead asks.** No model does the merge. Runs go in the lead's order, and the first that fails stops the rest. Only the commit that was checked is merged, and a run whose required review is pending, blocked or never finished is refused, unless somebody who may do so has accepted it. Below high risk that can be the lead, with a reason; at high risk only the owner. The project's checks run again after each merge. A conflict is aborted and its files are named; failed checks take the branch back to where it was. [`server/workspaces/integrate.ts`](../../server/workspaces/integrate.ts)

## When something stops in the middle

Runs, reviews, waits and timers are records in a local database, `hattera.db`. After a restart [`server/routing/reconcile.ts`](../../server/routing/reconcile.ts) goes through them. A run that was cut before its first tool call is started once more. Other running ones are marked as interrupted and the lead is told once. Queued and waiting runs stay as they were.

## Work handed over in a conversation

A bot can also ask a teammate directly, without a routed run. That older queue is [`server/delegations.ts`](../../server/delegations.ts). [`server/job-threads.ts`](../../server/job-threads.ts) gives each job one thread of its own, so a job does not read the chat of the ones before it. When a job has to move to another thread, the new one starts with a short handover: what was asked first, what was asked last and what came of it. A routed run that is sent again gets the same kind of handover.

## What is where

| Part | File | Tests |
| --- | --- | --- |
| Brief, result, report | [`delegate.ts`](../../server/routing/delegate.ts) | [`delegate.test.ts`](../../server/routing/delegate.test.ts), [`delegate.e2e.test.ts`](../../server/routing/delegate.e2e.test.ts) |
| Risk | [`risk.ts`](../../server/routing/risk.ts) | [`risk.test.ts`](../../server/routing/risk.test.ts), [`run-risk.test.ts`](../../server/routing/run-risk.test.ts) |
| End of a turn | [`hand-in.ts`](../../server/routing/hand-in.ts) | [`hand-in.test.ts`](../../server/routing/hand-in.test.ts) |
| Project tests | [`check-gate.ts`](../../server/workspaces/check-gate.ts), [`checks.ts`](../../server/workspaces/checks.ts) | [`check-gate.test.ts`](../../server/workspaces/check-gate.test.ts), [`checks.test.ts`](../../server/workspaces/checks.test.ts) |
| Review and rework | [`review-chain.ts`](../../server/routing/review-chain.ts) | [`review-chain.test.ts`](../../server/routing/review-chain.test.ts), [`second-review.test.ts`](../../server/routing/second-review.test.ts) |
| Who may review | [`independence.ts`](../../server/routing/independence.ts) | [`independent-review.test.ts`](../../server/routing/independent-review.test.ts) |
| Lead as the reader | [`assurance.ts`](../../server/routing/assurance.ts) | [`assurance.test.ts`](../../server/routing/assurance.test.ts), [`lead-reads.e2e.test.ts`](../../server/routing/lead-reads.e2e.test.ts) |
| Fix in the same chat | [`rework-route.ts`](../../server/routing/rework-route.ts) | [`own-chat.test.ts`](../../server/routing/own-chat.test.ts) |
| One review for several runs | [`review-groups.ts`](../../server/routing/review-groups.ts) | [`review-group.test.ts`](../../server/routing/review-group.test.ts) |
| Merge | [`integrate.ts`](../../server/workspaces/integrate.ts) | [`integrate.test.ts`](../../server/workspaces/integrate.test.ts) |
| Reports an engine reads | [`job-reports.ts`](../../server/job-reports.ts) | [`job-reports.test.ts`](../../server/job-reports.test.ts) |
| One thread per job | [`job-threads.ts`](../../server/job-threads.ts) | [`job-threads.test.ts`](../../server/job-threads.test.ts) |
| Restart | [`reconcile.ts`](../../server/routing/reconcile.ts), [`spine.ts`](../../server/routing/spine.ts) | [`reconcile.test.ts`](../../server/routing/reconcile.test.ts), [`spine.test.ts`](../../server/routing/spine.test.ts) |

Two files have names that mislead. [`check-turn.ts`](../../server/routing/check-turn.ts) tests an engine's permissions and sign-in, not the project. [`report.ts`](../../server/routing/report.ts) makes the routing figures in Settings, not the report to the lead.

## Known limits

- **No test command, no proof.** Hattera then says unchecked, and only a review looks at the work.
- **A review is a model's reading.** It can miss a fault. In [our own runs](../benchmarks.md) the same fault got past the check three times.
- **Another bot is not always there.** At normal risk the work then goes on and the result says that nobody reviewed it. High-risk work waits for the owner.
- **Another model is preferred, not promised.** If no other can run, the same model on another bot reviews, and the result says so.
- **The review policy per role can be read but not edited yet.**
- **Merging stops at the integration branch.** Getting it into the project's main branch is not part of this step.
- **A small job costs more this way** than with one bot. See [the figures](../benchmarks.md).

Next: [how a bot has things looked up while it works](helpers-and-smat.md).
