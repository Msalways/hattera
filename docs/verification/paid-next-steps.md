# Paid next steps, with model routing

With model routing on, a step after a bot's work is a conversation of its own:
a retry, a review, a rework. Four rules in the shared routing code decide when
one starts, on which model, and what it has to read. They hold for every
engine. With routing off there are no such steps, and none of this applies.

## Work that only a usage limit keeps waiting

When every model that may do a new job is at its limit, and a limit ends within
six hours, the job is kept and starts by itself then
(`server/routing/hold.ts`). The bot that asked is told once when that is. A
held job keeps nobody behind it waiting, starts early when its limit is lifted
early, and fails with a word to its lead when the limit goes on for hours past
its end.

A running job whose account hits its limit moves to another model as before.
When none can take it, it is parked in its own conversation until its account
resets, instead of failing.

A limit with no known end, or one further off than six hours, is refused as
before.

## Somebody left to review high-risk work

High-risk work is reviewed by a model that made none of it. Before a run of
such work is routed, Hattera asks its own reviewer choice who could review it.
If only one model is left, that model is kept out of the run
(`server/routing/keep-reviewer.ts`), and out of a rework of it. A review group
counts all its slices. Nothing is kept when two or more could review, or when
the lead or the owner named the model. The run's reason says when a model was
kept free.

## What a review reads

A review is given the change it has to judge, and not again what a review has
judged already (`beginningOf` and `judgedBefore` in
`server/routing/review-start.ts`).

- One job's review is about that job's work. In an integration work copy, which
  holds the work of many jobs, that begins where the job began, not where the
  copy did.
- A review after a rework is given what changed since the commit the last one
  judged. So is the first review of a job that redoes or carries on work in the
  same work copy.

The commits come from Hattera's own records and from git, not from what a bot
says. What blocks is the same as in every review. The reviewer has the whole
work in its checkout, is told how to show all of it, and is told that a fault
it finds in the rest still counts.

The whole work is given again whenever that would leave something unread or
unsaid:

- the review before was not by the reviewer its work asked for, or judged it at
  a lower risk
- it left a fault open that this review is not given
- the work does not go on from the commit it judged
- others' work was merged in since

## The notes of a review

A review can pass with notes: minor findings that hold nothing up. The lead is
told that nothing has to be done about them. Each is given to one later job
that works on that code anyway (`server/routing/notes.ts`), so that none needs
a job and a review of its own.

- The job's work copy has to hold the commit the note is about, as git says.
- When both the note and the job's brief name files, they have to share one. A
  note about other files waits for another job.
- A job is given five notes at most. It settles one only in code it changes
  anyway, and its reviewer is told so.
- Who got a note is written on it. It is free again when that job failed and no
  other try of it is under way or done.

Work merged in a way that leaves the reviewed commit out, such as a squash,
no longer holds it, and its notes go to nobody. The lead can still read them.

## Run the checks

```sh
pnpm exec vitest run server/routing/hold.test.ts server/routing/keep-reviewer.test.ts server/routing/second-review.test.ts server/routing/notes.test.ts
pnpm exec vitest run server/routing/review-chain.test.ts server/routing/review-group.test.ts server/routing/failures.test.ts server/routing/queue.test.ts
```

They use a real database, real git work copies and the routes a bot's tools
call, with no engine and no server. They do not show how many tokens a step
uses. That needs live models (`evals/live/token-bench`).
