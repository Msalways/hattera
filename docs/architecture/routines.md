# Routines

A routine is saved work that starts without you: at a time, through a webhook, or when something new appears in a connected app. Each run is an ordinary turn in a chat of its own, and its report goes to the bot's main chat or the one you chose.

What you turned on is what runs. Hattera keeps a mark of every field at the moment a routine is turned on and compares it before each start. If they differ, the routine goes on hold and you are told.

This page is about the code. For cron rules, time zones and what you see on the screen, read [Routine schedules](../routine-schedules.md).

## The whole path

```mermaid
flowchart TB
    clock["Clock"] --> same{"<b>Still what was<br/>turned on?</b>"}
    app["Something new<br/>in an app"] --> watcher["Watcher<br/>conditions, limits"]
    watcher --> same
    hook["Webhook"] --> queue
    same -->|"no"| hold["On hold,<br/>you are told"]
    same -->|"yes"| queue["<b>Queue</b><br/>oldest first"]
    clock -->|"over 12 hours late"| missed["Missed"]
    queue -->|"changed while<br/>it waited"| missed
    queue -->|"bot is free"| run["A turn in<br/>a chat of its own"]
    run --> report["Report"]
    classDef accent stroke:#c2453b,stroke-width:2px
    class same,queue accent
```

## What can start one

| Start | How it works | Where |
| --- | --- | --- |
| **A time** | Once, daily, on weekdays, at an interval, or a cron rule with a time zone. Checked every 10 seconds while Hattera runs | [`shared/routine-when.ts`](../../shared/routine-when.ts), [`shared/routine-schedule.ts`](../../shared/routine-schedule.ts) |
| **An app Hattera looks into** | GitHub: a pull request is opened, or is ready for review. Todoist: a task is added, completed or commented on. Hattera looks every 5 minutes, or less often if you choose | [`server/routine-events/looking/`](../../server/routine-events/looking) |
| **An app that tells Hattera** | The triggers Composio offers for the apps you connected there. Only with your own Composio project key | [`server/routine-events/composio-starts.ts`](../../server/routine-events/composio-starts.ts) |
| **A webhook** | A request to the webhook's own address. Webhooks are set up apart from routines and use the same queue | [`server/webhooks.ts`](../../server/webhooks.ts), [`server/webhook-ingress.ts`](../../server/webhook-ingress.ts) |
| **You** | **Run now**, for a routine that has a time | [`server/routines.ts`](../../server/routines.ts) |

App starts need no switch. They are offered in the form as soon as such an app is connected. A routine can have up to three starts, one of them a time.

## Step by step: turning one on

1. **Read.** The form, a bot's request, a package and an old file all go through one reader. It returns a version of the routine, or a list of what is wrong with it. [`shared/routine-version.ts`](../../shared/routine-version.ts)
2. **Turn on.** One function puts a version into use. It accepts only a person, or a bot that was asked in a chat. Routines from a package, a backup or a template arrive off. `switchOn` in [`server/routines.ts`](../../server/routines.ts)
3. **Mark.** Each field of the version is hashed and kept with the routine: name, starts, conditions, who does it, the instructions, where results go and the limits. [`server/routine-fingerprint.ts`](../../server/routine-fingerprint.ts)
4. **Keep the old one.** The version that ran before moves to the history, which holds ten. Going back makes a new version with the old content. A change by anyone else waits beside the routine until you take it or drop it.

A bot can ask for a routine in a chat. A change to its own routines applies directly and shows a line with **Undo**. One for another bot shows a card first, unless the chat has full access. [`server/routine-requests.ts`](../../server/routine-requests.ts), [`server/direct-apply.ts`](../../server/direct-apply.ts)

## Step by step: from a start to a run

1. **Compare.** When a start is due, the version in use is hashed again and compared field by field with the mark. If the routine names a level, Hattera also checks that a model of that level can run now.
2. **Hold, if needed.** A routine on hold starts nothing. If a field changed, for example because the file was edited, you have to look at it and turn it on again. If no model can run, it is checked again every minute and goes on by itself.
3. **Queue.** The run is saved with a copy of what it will do, before anything starts. While an earlier run of the same routine is still queued or working, a new time is skipped and counted, or waits if you set it to queue. At most one scheduled run waits per routine.
4. **Wait for the bot.** The oldest run goes first. If the bot is busy, the run waits, and after 30 minutes you are told once.
5. **Check again.** Just before it starts, the run is compared with the copy that was queued, and the routine with its mark. If either changed, the run is recorded as missed, with the reason.
6. **Run.** Hattera opens a chat for the run and starts a turn in it, as described in [A turn](a-turn.md). A setting lets runs join the chat they report to. A routine for a room starts a room goal. With a time limit set, a run that reaches it is stopped.
7. **Report.** Every change of a run updates one card in the chat that gets the results. A failed or missed run also sends a notification. When a run is missed because its routine goes on hold, the one notice about the hold takes its place.

Webhook runs skip the comparison in steps 1 and 5, because they come from a webhook and not from a routine.

## Step by step: something new in an app

1. **Begin.** When the routine is turned on, the watcher notes what is already there. That starts nothing. If the first look fails and the app is its only start, the routine goes off again and says why. [`server/routine-events/watcher.ts`](../../server/routine-events/watcher.ts)
2. **Save first.** Each event becomes a row in `hattera.db` before it can start anything. Its id is made from the routine, the start and the app's own name for the event, so the same event starts one run even after a stop in between. [`server/routine-events/store.ts`](../../server/routine-events/store.ts)
3. **Hold against the rules.** All conditions must be true. By default at most 10 events an hour and 50 a day start a routine. The rest wait, and an event older than 12 hours starts nothing. [`shared/routine-conditions.ts`](../../shared/routine-conditions.ts), [`shared/routine-starts.ts`](../../shared/routine-starts.ts)
4. **Start.** The event goes to the routine manager, which makes the comparison above and queues the run.
5. **Say when it cannot watch.** If the app is signed out or does not answer, the routine shows since when and why, and you are told once. Troubles that may pass are told after three looks or 15 minutes.

## Runs that carry text from outside

A webhook's run and a run started by an app contain text that somebody else wrote. Such a run reads what came in, thinks and reports. It has no commands, web, connected apps, computer, memory or other bots, at every level of the bot. The instructions you wrote and the text from outside are marked apart. Its reports go to a chat of their own, which keeps the same limits. [`server/outside-text.ts`](../../server/outside-text.ts), [`server/routine-events/prompt.ts`](../../server/routine-events/prompt.ts)

## When Hattera was off

| What | After the next start |
| --- | --- |
| A time that passed up to 12 hours ago | Runs once, however many times were passed |
| A time that passed longer ago | Recorded as missed |
| A run that was queued | Still queued, and checked again before it starts |
| A run that was working | Recorded as failed, and not started again |
| New things in an app | Looked up again. Older than 12 hours starts nothing |
| A webhook request | Not received. The sender has to send it again |

The same delivery id from a webhook within seven days gives the first run back and starts no second one.

## What is where

| Part | File | Test |
| --- | --- | --- |
| Clock, queue, hold, versions | [`server/routines.ts`](../../server/routines.ts) | [`server/routines.test.ts`](../../server/routines.test.ts), [`server/routine-versions.test.ts`](../../server/routine-versions.test.ts) |
| The mark of what was turned on | [`server/routine-fingerprint.ts`](../../server/routine-fingerprint.ts) | [`server/routine-versions.test.ts`](../../server/routine-versions.test.ts) |
| The shape of a routine | [`shared/routine-version.ts`](../../shared/routine-version.ts) | [`shared/routine-version.test.ts`](../../shared/routine-version.test.ts) |
| Requests from a bot | [`server/routine-requests.ts`](../../server/routine-requests.ts) | [`server/routine-requests.test.ts`](../../server/routine-requests.test.ts) |
| Watching apps | [`server/routine-events/watcher.ts`](../../server/routine-events/watcher.ts) | [`server/routine-events/watcher.test.ts`](../../server/routine-events/watcher.test.ts) |
| GitHub and Todoist lists | [`server/routine-events/looking/rows.ts`](../../server/routine-events/looking/rows.ts) | [`server/routine-events/looking/looking.test.ts`](../../server/routine-events/looking/looking.test.ts) |
| Composio triggers | [`server/routine-events/composio-starts.ts`](../../server/routine-events/composio-starts.ts) | [`server/routine-events/composio-starts.test.ts`](../../server/routine-events/composio-starts.test.ts) |
| Webhooks | [`server/webhooks.ts`](../../server/webhooks.ts) | [`server/webhooks.test.ts`](../../server/webhooks.test.ts) |
| Limits on text from outside | [`server/outside-text.ts`](../../server/outside-text.ts) | [`server/outside-text.test.ts`](../../server/outside-text.test.ts) |
| Starting up | [`server/runtime.ts`](../../server/runtime.ts) | [`server/routines-startup.test.ts`](../../server/routines-startup.test.ts) |

Routines and their runs are in `routines.json` in the data folder. About 2,000 runs are kept, and runs that still work are never dropped. Events from apps are in `hattera.db`.

## Known limits

- Nothing runs while Hattera is off or the computer sleeps.
- Looking into an app works for the five starts above. Another app needs its list described in [`rows.ts`](../../server/routine-events/looking/rows.ts), or a Composio trigger.
- Composio events that come while the line to it is down are not sent again, so some can be missing.
- A routine for a room cannot start from an app yet.
- The code can read data from an app before a run starts and hand it to the run ([`server/routine-reads/`](../../server/routine-reads)). No app is set up for that yet, so the form does not show it.
- A run that a restart cut off is not repeated, since part of its work may be done.
