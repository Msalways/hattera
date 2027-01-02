# Routing: who picks the model

When work is handed out, somebody says how hard it is and Hattera picks the model. The choice comes from lists the owner has accepted, one per level, with models from any provider side by side. The router reads no price, no model name and no model's opinion to make that choice. It has no chance in it either: the same work, levels and account state give the same model. How hard the work is comes from the lead, which is a model, so that part can differ.

**Off by default.** Switch it on under **Settings, Model routing**, for everyone or for one team. A team's own choice wins over the setting for everyone. The first time, Hattera has to be restarted; turning it off holds from the next turn. The rule is `routingSpineEnabled` and `teamRoutingOn` in [`server/config.ts`](../../server/config.ts).

```mermaid
flowchart TB
    ask["Work is handed out<br/>difficulty and risk"] --> start["Start level"]
    learned["Results of<br/>earlier work"] --> start
    failed["Second failed check<br/>of this work"] --> start
    start --> router["<b>Router</b><br/>first model in the level<br/>that can run now"]
    levels["<b>Levels</b><br/>five ordered lists"] --> router
    yes["Yes to pay per use"] --> router
    quota["Limits of<br/>each account"] --> router
    router -->|"one can run"| run["Run on that model,<br/>with the reason kept"]
    router -->|"all at a limit that<br/>ends within 6 hours"| hold["Wait, then start"]
    router -->|"nothing can run"| refuse["Refused, with what<br/>the owner can do"]
    run --> learned
    classDef accent stroke:#c2453b,stroke-width:2px
    class router,levels accent
```

## Step by step

1. **The pool lists the models.** It holds the models of each engine that is ready. Nothing is deleted from it, and its version number moves with every change. [`server/routing/pool.ts`](../../server/routing/pool.ts)

2. **Hattera drafts five levels:** extra hard, hard, normal, easy and very easy. The draft goes account by account and judges a model's size by its maker's public list price. An older version stands behind the newer one. A model whose size cannot be told is left out, with the reason. Between makers the draft claims no order: accounts follow each other as they were added. [`server/routing/draft.ts`](../../server/routing/draft.ts)

3. **The owner accepts the draft or moves models.** Until then nothing moves up a level and nothing is learned. Later, a new model is placed for the owner with a notice and an undo, or it waits if the owner prefers to be asked. A model the owner placed is never moved. [`server/routing/placing.ts`](../../server/routing/placing.ts)

4. **The lead says how hard the work is, not which model.** Each level has a short text that says what belongs there, and the owner may write their own. The lead is told to judge by what can go wrong: small is not easy, and when not sure it is normal. [`server/routing/levels.ts`](../../server/routing/levels.ts)

5. **The start level is worked out.** It is the level that was said, else the role's, else normal. Two rules then apply:
   - High-risk work starts at hard or above. If nothing there can run it may fall to normal, never lower.
   - A level below normal is used only when something other than the model will judge the result: a project test that Hattera runs, or a review by another bot. [`server/routing/judged.ts`](../../server/routing/judged.ts) decides that when the work is handed out. Small text calls that Hattera makes itself, and routines whose owner set the level, are not held to this.

6. **The router takes the first model in that level that can run.** Out are, among others, models that are signed out, at a limit, without the owner's yes, or without something the work needs. Jobs handed out at the same time are spread over the accounts. An older version runs only while its newer one cannot. If nothing in the level can run, the levels above are tried, nearest first, then those below. [`server/routing/router.ts`](../../server/routing/router.ts)

7. **The lead may pick another model, within limits.** The pick must stand in the work's level or below it and needs a one-line reason. A pick above the level is refused. Each decision is kept with its candidates, what was ruled out and why this model took the work. [`server/routing/route-decisions.ts`](../../server/routing/route-decisions.ts)

8. **The result is checked.** A project test or another bot judges it. A review runs on the level of the work it checks, at least normal, and a model from another maker goes first. A weaker model reviews only when nothing stronger can run, and the result says so. Work that fails twice can move up a level.

## At a limit

An account is one engine set up in Hattera. What is known of its limits comes from the vendor's own readings and from limit errors. Where a vendor says nothing, the account reads as unknown, and unknown rules nothing out. [`server/routing/quota.ts`](../../server/routing/quota.ts)

- **A running job hits a limit that ends soon:** it waits on its own model. Soon means within 15 minutes by default, and the owner can change it.
- **Otherwise, when another model can run:** the next one in the level takes over, whichever provider it is from.
- **Nothing else can take the work, and the limit ends within six hours:** a new job waits in the queue and starts by itself; a running one is parked in its own thread until the reset. [`server/routing/hold.ts`](../../server/routing/hold.ts), [`server/routing/queue.ts`](../../server/routing/queue.ts)
- **The end is further off, or not known:** the work is refused, and the lead and the person decide.

On an account the lead itself uses, the last 20 percent of the 5-hour window is kept for the lead by default. What happens after each kind of failure is one table, in [`server/routing/failures.ts`](../../server/routing/failures.ts).

## Accounts that charge per use

[`server/routing/billing.ts`](../../server/routing/billing.ts) sorts each account into free, subscription, per use or unknown. Free and subscription accounts need nothing. An account that charges per use waits for the owner's yes, and so does one where Hattera cannot tell.

The yes is given once per account, is kept with its time, and can be taken back. A model that someone added to a subscription engine themselves is not covered by the plan, so it waits too. Without the yes a model is not a candidate, cannot be picked by the lead, and does not start. One function holds that answer for every caller: [`server/routing/usable.ts`](../../server/routing/usable.ts).

## How levels learn from results

[`server/routing/learned-levels.ts`](../../server/routing/learned-levels.ts) looks at one role, one level and one exact model at a time.

- **Up:** when 3 of its last 5 judged results were wrong, such work starts at the nearest level above that holds another model that can run.
- **Back down:** after 3 good results up there, the first model gets a try again. Each time it fails again, twice as many are needed, up to 24.
- **What counts:** only first tries, and only results judged by something other than the worker. Unchecked work, minor findings and runs that never started do not count. [`server/routing/match-record.ts`](../../server/routing/match-record.ts) keeps that record, and [`server/routing/makers.ts`](../../server/routing/makers.ts) tells who made the work.
- **Undo:** the raise is worked out again at every read, so only the owner's undo is stored.

This never changes a level the owner set for the work, and a new version of a model starts with a clean record.

## What is where

| Part | File | Tests |
| --- | --- | --- |
| Level texts and order | [`levels.ts`](../../server/routing/levels.ts) | [`levels.test.ts`](../../server/routing/levels.test.ts) |
| First draft | [`draft.ts`](../../server/routing/draft.ts) | [`draft.test.ts`](../../server/routing/draft.test.ts) |
| New models | [`placing.ts`](../../server/routing/placing.ts) | [`placing.test.ts`](../../server/routing/placing.test.ts), [`level-upkeep.test.ts`](../../server/routing/level-upkeep.test.ts) |
| Pool | [`pool.ts`](../../server/routing/pool.ts) | [`pool.test.ts`](../../server/routing/pool.test.ts), [`pool-levels.test.ts`](../../server/routing/pool-levels.test.ts) |
| What a lead may propose | [`pool-gate.ts`](../../server/routing/pool-gate.ts) | [`pool-gate.test.ts`](../../server/routing/pool-gate.test.ts) |
| The choice | [`router.ts`](../../server/routing/router.ts) | [`router.test.ts`](../../server/routing/router.test.ts), [`vendor-routing.test.ts`](../../server/routing/vendor-routing.test.ts) |
| Limits | [`quota.ts`](../../server/routing/quota.ts) | [`quota.test.ts`](../../server/routing/quota.test.ts) |
| Waiting for a reset | [`hold.ts`](../../server/routing/hold.ts) | [`hold.test.ts`](../../server/routing/hold.test.ts) |
| Yes to pay per use | [`billing.ts`](../../server/routing/billing.ts), [`usable.ts`](../../server/routing/usable.ts) | [`money-yes.test.ts`](../../server/routing/money-yes.test.ts) |
| Learning | [`learned-levels.ts`](../../server/routing/learned-levels.ts) | [`learned-levels.test.ts`](../../server/routing/learned-levels.test.ts) |
| Across providers, end to end | the parts above | [`cross-provider-routing.e2e.test.ts`](../../server/routing/cross-provider-routing.e2e.test.ts) |

## Known limits

- **The draft is a guess from list prices.** A price says something about a model's size and nothing about how good it is at your work. That is why the owner accepts it.
- **The lead can rate work wrongly.** Learning corrects it only after several judged results, and only for the same role, level and model.
- **Work that nobody checks teaches nothing.** Without project tests or reviews, the levels stay as they are.
- **Limits are only as good as what a vendor tells.** When nothing is known, Hattera learns of a limit from the error.
- **Limits that hold for one model only are not used.** The router looks at an account's 5-hour and weekly windows.
- **While no level holds any model at all, the router takes what is there.** Once one level holds a model, a model in no level gets no work by itself.
- **Routing can cost more.** In our own runs it sent fewer tokens and had a higher price. See [the figures](../benchmarks.md).

Next: [what happens to the work after the model is picked](team-work.md).
