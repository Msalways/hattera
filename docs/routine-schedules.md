# Routine schedules

Ask a bot in ordinary language, for example:

> Prepare a report at 9 am on the first of every month, in Asia/Kolkata.

The bot turns calendar timing into a cron expression, and Hattera validates
it. A routine for the bot you asked is scheduled at once, and a line in the
chat shows it with **Undo**. One for another bot, or one past 20 routines that
are on, shows a card first with the rule, its timezone and the next three
dates, and nothing is scheduled until you confirm. In a chat with full access
no card is shown. The scheduler wakes the
bot at the matching time; no model runs in the background to check the date.

In **Routines → New routine**, open the **When** line and choose **Every month**,
**Every year** or **Cron expression**. Every month offers days 1–31 and
**Last day**. The form shows the next five runs before you turn it on. The timezone defaults to your browser's zone for a new preset and
can be changed. Saved cron routines retain their own zone even on another
computer. Editing just a title or instructions preserves the exact schedule.

## Advanced cron

Cron uses five fields: **minute hour day-of-month month day-of-week**.
An explicit IANA timezone such as `America/New_York`, `Asia/Kolkata`, or `UTC`
is required. Examples:

| Timing | Expression |
| --- | --- |
| First of each month at 09:00 | `0 9 1 * *` |
| Last day of each month at 09:00 | `0 9 L * *` |
| Second Monday of each month at 09:00 | `0 9 * * MON#2` |
| January 1 at 09:00 each year | `0 9 1 1 *` |
| Weekdays at 09:00 and 17:00 | `0 9,17 * * MON-FRI` |
| Every 15 minutes during weekday working hours | `*/15 9-16 * * MON-FRI` |

The app uses [Croner](https://github.com/Hexagon/croner) to calculate dates,
shared by the server and preview. It does not create a second timer service.
Lists, ranges, steps, `L`, `W`, and `#` follow that library's calendar semantics.
As with standard cron, restricting both day-of-month and day-of-week means
**either** field may match; leave one as `*` when you intend just the other.
Seconds, year fields, macros such as `@reboot`, shell commands, and arbitrary
code are not accepted. The finest resolution is one minute.

For elapsed-time repetition such as **every 90 minutes**, use the existing
interval schedule. Cron fields describe calendar positions: `*/90` in the
minutes field does not mean every 90 elapsed minutes. Holidays, external events,
and conditions such as "after a payment arrives" are not calendar expressions;
use an appropriate event/webhook workflow instead of a fake weekly schedule.

## Dates, clock changes and downtime

- Dates that do not exist are skipped: the 31st skips shorter months and
  February 29 runs in leap years. **Last day** handles every month.
- Daylight-saving gaps move the chosen wall-clock time forward through the
  gap. During a repeated hour, a matching clock time runs once, at its first
  occurrence. The preview uses the same calculation as execution.
- Routine execution defaults to **Bot’s current setup**: its selected model and
  configured computer, including a self-hosted VPS. No Boat key is needed for
  that VPS. **Boat cloud computer** is a separate, explicit choice: the bot's
  own model works on its Boat. The agent tools call these `run_on: "maus"` and
  `run_on: "box"`; legacy stored `runOn: "cloud"` still means Boat and is not
  migrated to a different runner.
- Hattera must be running to dispatch routines, including cloud-targeted
  routines. There is no external always-on scheduling service: the schedule
  runs inside the app on your computer — it is not Grok's or anyone's cloud —
  so a sleeping computer or a quit app runs nothing, and the app cannot wake
  a sleeping Mac. The desktop app does the one thing it can: while plugged
  in, it keeps the computer from idle-sleeping for the hour before a due
  routine and while one runs (Automations → *Keep this computer awake for
  routines*, on by default; a closed lid still sleeps). For true 24/7, run
  Hattera on a VPS — see [deploy-vps.md](deploy-vps.md).
- Existing catch-up policy remains: up to 12 hours late, one missed occurrence
  can be dispatched; older work receives a missed-run receipt. The next date
  advances without replaying every missed minute. Queued/running/waiting work
  for the same cron routine does not accumulate overlapping copies.
- Existing one-time, daily/weekday and interval schedules are not migrated or
  reinterpreted. Packages, team backups and bot templates carry every kind
  of schedule and the level; imports stay off until you turn them on. Older phone apps safely treat cron as a newer schedule;
  use chat or the desktop/web editor for it, rather than converting it to daily.

Cron series are edited through the routine form rather than calendar dragging,
which could otherwise ambiguously change an entire expression. Dense calendar
projections are bounded per day; Run logs remain the source of actual outcomes.

## Turning on, versions, and "On hold"

A routine is on because you turned it on, or because a bot you asked did so in
your conversation. One that comes with a package, a team backup or a copy of a
workspace arrives off. Routines that were on before routines had versions stay
on, and say so.

What you turned on is what runs. Hattera keeps the version that is in use, a
change that is not in use yet, and the last ten versions that ran, so you can
go back to an earlier one. Going back makes a new version with the old content.

A routine can name a **level** (very easy to extra hard) instead of using its
bot's own model. Each run then takes a model from your own group for that
level, and every bot in the run keeps the one it was given. A run never moves
to another level by itself. A model you pick in the run's conversation while
it is going is used instead, and what you write there yourself runs on that
conversation's own model.

A routine goes **On hold** instead of running when:

- it is no longer what was turned on, for example because its file was edited;
- no model of its level can run now, or every one of them charges for each use
  and waits for your yes;
- it has a level and model routing is off.

It says which, and you are told once. The first needs you to look at it and
turn it on again; changing something else in it does not do that. The others
end by themselves once a model can run. A routine
on hold keeps no backlog and does not keep the computer awake. One that runs a single time keeps that time, and
counts as missed after twelve hours.

A screen sends along which version it showed (`seen`, the routine's
`updatedAt`). When the routine has changed since, the change is refused and
the person sees the newer one first. In the form, what they typed stays on
their side, and the lines they did not touch follow the newer version.

A one-time routine whose time has passed cannot be turned on until it has a
later time.

### The file

Routines are kept in `routines.json`. The first time this version changes a
file from before, it leaves a copy beside it: `routines.before-versions.json`.
An earlier Hattera that opens the new file shows none of these routines and
starts none, and leaves them in the file as they are. To go back to an earlier
Hattera for good, quit it and put the copy in place of `routines.json`.

One reader, `readRoutineVersion` in `shared/routine-version.ts`, reads a
routine from the form, a bot's request, a package, a team backup, a template
and a saved file. Its table `ROUTINE_FIELDS` has one line for each field.
