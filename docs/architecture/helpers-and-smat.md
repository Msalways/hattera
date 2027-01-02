# Helpers, and what comes from SMAT

A helper looks something up for a bot while the bot works. It gets one question, reads files, and gives a short answer back, so the files stay out of the bot's own chat. The answers stand on a board that belongs to the conversation, and the bot can add to it and correct it.

**Off by default.** Helpers come with model routing: **Settings, Model routing**. Without it, the `run_helpers` tool is not offered.

```mermaid
flowchart TB
    bot["Bot at work"] -->|"a few questions"| plan["Check the whole plan"]
    plan -->|"not valid"| bot
    plan --> board["<b>Board</b><br/>question, state, answer"]
    board -->|"up to 3 at once"| helper["<b>Helper</b><br/>one question, no chat"]
    router["Router<br/>by difficulty"] --> helper
    helper -->|"read, search, list"| look["Hattera looks<br/>in the folder"]
    look --> helper
    helper -->|"answer, and<br/>what is missing"| board
    board -->|"new answers in full"| bot
    bot -->|"ask again, or add"| plan
    board --> tab["Helpers tab"]
    classDef accent stroke:#c2453b,stroke-width:2px
    class board,helper accent
```

## Step by step

1. **The bot calls `run_helpers` with a few questions.** Each has a name and must stand by itself. It can come with files, with text, with the form the answer should have, and with the names of tasks it builds on. The tool tells the bot to look itself when it is only about one or two files. [`server/drivers/agents-catalog.ts`](../../server/drivers/agents-catalog.ts)

2. **The plan is checked whole before anything starts.** It is data that Hattera reads, not a script it runs. Unknown names, circles and more than 12 tasks on a board are refused with the reason. A question without a difficulty counts as easy. [`server/helpers/plan.ts`](../../server/helpers/plan.ts)

3. **The router picks a model for each question** by its difficulty, as for any other work. A helper may run on an easy level because the bot that asked reads the answer. [`server/helpers/models.ts`](../../server/helpers/models.ts)

4. **The helper works in a small loop.** It is a plain text call to the model with the question and nothing else: no role, no memory, no team, no conversation. Each reply is either a request to look or the answer. It has 7 calls, and the last one has to answer. It is told never to guess and to say what it did not find. [`server/helpers/helper.ts`](../../server/helpers/helper.ts)

5. **Hattera does the looking.** The helper can read, search and list inside the bot's folder. Nothing is written, run or fetched. Places that hold keys or sign-ins are not read, and secrets in the text are blanked out. Because Hattera does it, a helper works the same on every engine that has a text call. [`server/helpers/look.ts`](../../server/helpers/look.ts)

6. **Tasks that build on others wait for them.** They start with those answers in hand. If one they need has no answer, they are skipped. At most 3 helpers of a board and 6 in all of Hattera work at once, and a turn can start 24. [`server/helpers/service.ts`](../../server/helpers/service.ts)

7. **The board comes back in the same call.** After 45 seconds Hattera returns what is there and names what is still at work; the bot can call again to wait. New answers are given in full. Ones the bot has read before are given by name only.

8. **A question asked again under its name replaces its answer.** Answers that were built on the old one are marked as outdated, and the bot is told to ask again if it matters. Nothing is repeated by itself. [`server/helpers/store.ts`](../../server/helpers/store.ts)

9. **Helpers end with the turn that asked.** The board stays with the conversation. The person sees it in the **Helpers** tab and can stop it there. What helpers cost is booked to the conversation that asked.

While a bot has Hattera's helpers, the engine's own helper tool is not offered beside it, unless the person has made helpers of their own for that engine. [`server/drivers/own-helpers.ts`](../../server/drivers/own-helpers.ts)

A reviewer gets no helpers. It has to look for itself, because what a helper says is a finding and not a check.

## What comes from SMAT

SMAT stands for Self-Managing Agent Teams: the paper [Self-Managing Agent Teams Achieve Collective Intelligence](https://arxiv.org/abs/2612.34628), with a [project page](https://delicatenorman.github.io/SMAT/). In it, every member of a team can bring in, let go, pause and wake others, and can write, correct and delete shared notes.

**Hattera is inspired by this paper. It is not an implementation of it.** The results in the paper are its authors' own. We have not repeated them and do not claim them for Hattera.

| Idea in the paper | What Hattera does | Code | Measured on its own? |
| --- | --- | --- | --- |
| A team starts small and grows with the work | A bot starts with a few questions and adds tasks to the same board from what the answers show | [`service.ts`](../../server/helpers/service.ts), [`plan.ts`](../../server/helpers/plan.ts) | No |
| Shared notes are corrected in place, so a later reader finds the newest | A question asked again replaces its answer on the board. What was built on the old one is marked | [`store.ts`](../../server/helpers/store.ts) | No |
| New versions of notes are added when they are read, and what was sent before is not rewritten | The board comes back as the answer to the call: new answers in full, known ones by name | [`plan.ts`](../../server/helpers/plan.ts) | No |
| The next step follows from the last one | The bot that did the work fixes it first. A second failure moves it up a level, and levels move with results | [`rework-route.ts`](../../server/routing/rework-route.ts), [`learned-levels.ts`](../../server/routing/learned-levels.ts) | No |

**What we left out is the main idea: a team without a lead.** In Hattera there is a lead that answers for the result, and roles stay fixed. Other differences:

- A helper is not a member of the team. It cannot bring in others, write to the board of its own accord or talk to another helper.
- Only the bot that asked can change what is on the board.
- Reviews by another bot, and the tests Hattera runs, are Hattera's own. They are described in [Team work](team-work.md).

[What we measured](../benchmarks.md) has one comparison from before and after these changes. It covers levels, job records, helpers and checks together: 19 percent fewer tokens over ten runs, and a price 14 percent higher. It cannot say which part did what.

## One record for each job

A second paper, [Handoff Debt](https://arxiv.org/abs/2606.02875), looks at what it costs when an agent takes over work and has to find out again what the one before it knew. It is why Hattera keeps one record for each job:

- **A short handover in place of the old chat.** When a job moves to another thread, the new one starts with what was asked and what came of it. [`server/job-threads.ts`](../../server/job-threads.ts), and `redoHandover` in [`server/routing/delegate.ts`](../../server/routing/delegate.ts) for a run that is sent again.
- **One full report.** The newest full report of a job stands for all the ones before it in what an engine reads. [`server/job-reports.ts`](../../server/job-reports.ts)

This was not measured on its own either, and the savings in that paper are its authors' own.

## What is where

| Part | File | Tests |
| --- | --- | --- |
| The loop of one helper | [`helper.ts`](../../server/helpers/helper.ts) | [`helper.test.ts`](../../server/helpers/helper.test.ts) |
| Read, search, list | [`look.ts`](../../server/helpers/look.ts) | [`look.test.ts`](../../server/helpers/look.test.ts) |
| Model for a question | [`models.ts`](../../server/helpers/models.ts) | [`models.test.ts`](../../server/helpers/models.test.ts) |
| Plan and board text | [`plan.ts`](../../server/helpers/plan.ts) | [`service.test.ts`](../../server/helpers/service.test.ts) |
| Running the board | [`service.ts`](../../server/helpers/service.ts) | [`service.test.ts`](../../server/helpers/service.test.ts) |
| Keeping the board | [`store.ts`](../../server/helpers/store.ts) | [`service.test.ts`](../../server/helpers/service.test.ts) |
| An engine's own helpers | [`own-helpers.ts`](../../server/drivers/own-helpers.ts) | [`own-helpers.test.ts`](../../server/drivers/own-helpers.test.ts) |
| Handover, one thread per job | [`job-threads.ts`](../../server/job-threads.ts) | [`job-threads.test.ts`](../../server/job-threads.test.ts) |
| One full report | [`job-reports.ts`](../../server/job-reports.ts) | [`job-reports.test.ts`](../../server/job-reports.test.ts) |

## Known limits

- **Helpers only read.** They cannot change a file, run a command or open a web page.
- **An answer can be wrong or incomplete.** It says what is missing, but nobody checks it except the bot that asked.
- **A helper knows only its question.** A badly put question gives a poor answer.
- **Search has limits:** 60 hits, 6,000 files and 8 seconds for each search. In a large project a question should name a folder.
- **It pays only when there is much to read.** For one or two files the bot is quicker alone.
- **Helpers do not go on between turns.** What was still at work when the turn ended is stopped.
- **Outdated answers are marked, not renewed.** The bot decides whether to ask again.

Back to [the overview](README.md).
