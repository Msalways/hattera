# Paid next steps, with model routing

With model routing on, a step after a bot's work is a conversation of its own:
a retry, a review, a rework. Four rules in the shared routing code decide when
one starts, on which model, and what it has to read. They hold for every
engine. With routing off there are no such steps, and none of these applies.
A fifth rule ends a worker's turn with its result, and so saves that turn's
last step.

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

## What is open is settled before the work starts

Whoever hands out work says with it what the request leaves open, what they
decided about each point, and an example (`decisions`, in
`server/routing/decisions.ts`). `delegate`, `coordinate_bots`, `delegate_bot` and
`send_to_bot` refuse a hand-off without the list. An empty list is an answer, and
five points are the most: with more open, the work is not ready to hand out. The
sender decides, and asks the person first only when a wrong choice would be
serious. This holds with routing on and off.

- The bot that does the work and the one that checks it read the same lines, and
  a checker can quote one like any line of the brief.
- A bot that finds another open point says so, with the reading it took, or
  stops and asks when a wrong guess would waste the work.
- A checker that finds the brief can be read two ways, where the other reading
  would make the work wrong for the person who asked, marks the blocking finding
  `for_lead: unclear`. No rework is asked, because it could only guess again. The
  lead redoes the work and settles the line, or accepts the work because it
  already does what was meant. A redo that settles nothing is refused
  (`settledForRedo` in `server/routing/delegate-internal.ts`).
- What is settled stays with the job. Its later runs carry it, and a point
  settled again replaces its earlier answer.
- Such a check says nothing about the work, so it neither raises the level nor
  counts in the record of how well a model does.

## Who checks work

A check gets the level of the work it checks, never below normal, and at least
hard for high-risk work (`reviewOrder` in `server/routing/router.ts`). Among the
models of that level or above, one of another maker comes first, then any other
model, then one Hattera cannot tell apart, then the model that did the work. A
weaker model never takes the check while the level has one that can run, or one
that comes back from a limit on its own. Ordinary work waits 30 minutes for
that, then goes on and says it was not checked. High-risk work waits as long as
it takes.

A bot never checks its own work. The same model on another bot, in a chat of its
own, does count, and the result says exactly that: "by another bot on the model
that did the work". The record of how well each model does counts only a review
by a model known to be another.

A check that a lead hands out itself, with `related_run`, follows the same order.

## Whose word lets work through that a check found wrong

Below high risk the lead decides, with `accept_review` and a reason that it tells
the person it works for. It can redo the work instead. For high-risk work, and
for work that breaks one of the owner's own standing rules, only the owner can
accept. When all that stopped the work is that its brief can be read two ways,
the lead that wrote the brief says which reading holds, at any risk.

## A follow-up starts at its own level

The model that did the work fixes what a check found, once: the same bot, in the
chat it did the work in (`ownChatOf` in `server/routing/delegate-internal.ts`).
When its model cannot run, the next at the work's level does it; when that bot has
no room or that chat cannot take it, it is a new chat. A second failure moves the work up a level, in a new chat,
and its next try stays there. A
follow-up starts at the level the lead gives it when the work it follows stands,
or when the lead calls it easier than before (`asRatedNow` in
`server/routing/work-so-far.ts`). It counts its own failures from then on. The
owner's word on the level stands over both.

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
work in its checkout and is told how to show all of it.

Lines whose ending alone changed are left out of what a review is given
(`leaveOutLineEndings` in `server/workspaces/git-kind.ts`). The reviewer is told
which files they are in.

The whole work is given again whenever that would leave something unread or
unsaid:

- the review before was not by the reviewer its work asked for, or judged it at
  a lower risk
- it left a fault open that this review is not given, such as one of another job
  in the same work copy
- the work does not go on from the commit it judged
- others' work was merged in since

## A recheck looks at the fix

The first check of a job reads all of its work. A check after one that found the
job not ready is a recheck, also when the lead sent the job out again itself
(`checkBefore` in `server/routing/review-chain.ts`). It is given every fault the
check before left open. It says for each whether it is gone, and whether what
changed since broke anything. For work with no commits it is given the result the
check before read, to compare.

Where Hattera cannot show what changed, it is a full check: the redo began in a
work copy of its own, or the check before does not count for this work.

A fault that was there at the last check, which did not name it, is marked
`for_lead: outside`. It is not lost and it starts no round of its own: once the
rest is right, the lead has it fixed, makes it a job of its own, or has the work
accepted as it is. A first check has nothing before it, so the mark means nothing
there.

## How often one job is checked

Checks that found a job not ready are counted over all of its runs, the lead's
redos too (`failedChecks`). After three in a row (`JOB_CHECKS`; more only where the
role's own policy allows more reworks) Hattera asks for no further rework, and the
lead decides how the job goes on: settle what keeps failing, split the work, have
it accepted as it is, or ask the person. Sending the same out again is refused. A
check that lets the work through, or work accepted as it is, starts the count
again.

## The notes of a review

A review can pass with notes: minor findings that hold nothing up. They are for
the lead to know and not to do. No job is started for one, and the lead tells the
person those they would want to know. Each is given to one later job that works
on that code anyway (`server/routing/notes.ts`).

- A finding is one or the other. What makes the work wrong for the person who
  asked is blocking, also when the brief can be read two ways, and is settled
  before the work goes on. The rest is a note, which says what the work does and
  asks nothing: `for_lead` is not kept on one.
- The lead reads a finding whole. Half of one reads as an open question, and a
  lead then looks into it and starts work.
- A lead that sees something the person asked for missing in a note redoes the
  same work with `previous_run`. Its check then reads only what changed.
- With routing off there is no review of this kind, and the same rule is in the
  reply that wakes a lead (`buildDelegationRevivalPrompt`): more work only for
  what the person asked for and does not have yet.

- The job's work copy has to hold the commit the note is about, as git says.
- When both the note and the job's brief name files, they have to share one. A
  note about other files waits for another job.
- A job is given five notes at most. It settles one only in code it changes
  anyway, and its reviewer is told so.
- Who got a note is written on it. It is free again when that job failed and no
  other try of it is under way or done.

Work merged in a way that leaves the reviewed commit out, such as a squash,
no longer holds it, and its notes go to nobody. The lead can still read them.

## A worker's turn ends with its result

A worker hands its result in with `submit_result`. Nothing is left for it to do
after that: a second result is refused, and the lead reads the result, not the
worker's closing words. An engine left to itself still asks its model once
more, for a goodbye that reads the whole conversation again. So Hattera asks
the engine to end the turn there (`server/routing/hand-in.ts`, `finishTurn` in
`server/contracts.ts`). The result then stands in the worker's conversation as
its last message.

Each engine ends it in the way it offers itself:

| Engine | How |
| --- | --- |
| Claude Code | Hattera's own hook answers that the turn is over. On Windows this needs Claude Code 2.1.139 or later. |
| Codex | The turn is interrupted while the hand-in is still being answered. Codex records that as a break by the user, so Hattera adds a note to the conversation that says what happened. A Codex that cannot take such a note is left alone. |
| Pi | The tool's result says that it ends the turn. |
| Engines that use an API key | Hattera runs the steps itself and makes no further one. |
| OpenCode, Antigravity and every other engine | Goes on to its closing words, as before. Cancelling a turn in OpenCode loses the count of its tokens. |

The turn goes on as before when

- the result was refused, so that the worker can correct it
- words were sent to the worker that it may not have read yet
- another tool of the turn is still at work, on an engine that would cut it off
- the engine says no, or fails to answer.

A turn that somebody stops is still a stopped turn. A turn ended this way counts
every token it used.

## A script and its run are one step

A bot that works on a project's files is told to write code of its own to a new
file and to run that file in the same step (`server/lead-review/script-note.ts`).
What has to be approved is unchanged: code after `-c` or `-e`, or in a heredoc,
still waits for the owner where actions are checked. Nothing limits how much a
reviewer checks.

## Run the checks

```sh
pnpm exec vitest run server/routing/hand-in.test.ts server/lead-review/script-note.test.ts server/hooks/hattera-hook.test.ts server/drivers/pi-mcp-extension.test.ts
pnpm exec vitest run server/drivers/claude.test.ts server/drivers/codex.test.ts server/drivers/pi.test.ts server/drivers/openai-chat-tools.test.ts -t "ends with the result it handed in|end with its result"
pnpm exec vitest run server/routing/hold.test.ts server/routing/second-review.test.ts server/routing/notes.test.ts
pnpm exec vitest run server/routing/review-chain.test.ts server/routing/review-group.test.ts server/routing/failures.test.ts server/routing/queue.test.ts
```

They use a real database, real git work copies and the routes a bot's tools
call, with no server and at most a pretend engine. They do not show how many
tokens a step uses. That needs live models (`evals/live/token-bench`).

`server/routing/hand-in.e2e.test.ts` plays a worker's whole turn on the real
server with a pretend engine. It starts a server, so CI or a person runs it
([`docs/ci.md`](../ci.md)).
