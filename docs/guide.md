# Hattera in depth

What the [README](../README.md) says in a line, in full. How each part is built, with diagrams and the files that do it: [architecture](architecture/README.md).

- [What you can do](#what-you-can-do)
- [How Hattera keeps the work small](#how-hattera-keeps-the-work-small)
- [Connected apps](#connected-apps)
- [Routines](#routines)
- [Changes a bot makes by itself](#changes-a-bot-makes-by-itself)
- [When something is interrupted](#when-something-is-interrupted)
- [Delegate, check, review and merge](#delegate-check-review-and-merge)
- [When to use a team](#when-to-use-a-team)
- [How Hattera picks a model](#how-hattera-picks-a-model)
- [Memory compared with other tools](#memory-compared-with-other-tools)
- [Limits and fine print](#limits-and-fine-print)

## What you can do

- **Bring your setup.** Hattera finds the rules, skills and notes you already have in your other AI tools on this computer, and takes over what you tick. Those tools keep their files, and you can take it all out again.
- **Hand a task to a lead.** A Chief of Staff assigns pieces to teammate bots on different engines and brings back what they report.
- **Get a second engine's opinion.** Put two bots on different engines in one room, point the room at your repo, and have both review the same change.
- **Switch models without starting over.** Move a bot from Claude Code to Codex and it keeps its notes. Open them in any editor.
- **Work in a project folder.** A chat in a folder gets Changes and Terminal tabs, and Hattera snapshots the folder before each turn so you can undo that turn's file changes.
- **Set how much each bot may do.** Approval levels are the provider's own permission modes, passed through. A Chief's level carries down to the work it delegates, and only ever raises it.
- **Connect an app once, for every engine.** Connect it, and your bots can use it, in chats, rooms and routines. You can limit it to some bots. It works the same for a bot on Claude Code, Codex or any other engine.
- **Set up a routine.** Run a bot every morning, for example to summarize overnight commits. Or start it when a pull request opens in GitHub, a task changes in Todoist, or a webhook comes in. Hattera has to be running.
- **Walk away.** After a dropped connection the bot tries again, as long as the work had not begun. After a restart, Hattera tells you what was cut off.
- **Share one bot over Tailscale.** Let a colleague use a bot you select. The work runs on your installation, and you can approve each request.
- **Beyond code,** attach files and work with documents, SQL, tables and charts, add skills, and set up voice replies. The built-in browser is experimental and stays off until you enable it.

## How Hattera keeps the work small

Each of these removes work that added nothing to the result.

- **A bot is shown what its role needs.** The rest waits in a menu it can open. Your own skills and connected apps stay.
- **The bot that did the work fixes it first,** in the same chat, so nothing has to be read again. When it fails a second check, the work can move to a stronger model.
- **Finished work is read once.** The lead gets one full report for each job. When the change is small, it is in the report.
- **Helpers do the looking up.** They search many files and bring back a short answer, so the files stay out of the bot's own chat. They only read.
- **"Small" does not mean "easy".** The lead rates work by what can go wrong unseen. When such work keeps coming back wrong from a model, Hattera starts it a level higher, and lowers it again when it goes well. You can undo that.
- **The check fits the risk.** For easy work whose tests passed, the lead can be the second reader. About 1 in 10 of those still goes to another bot, to find out whether that is enough. The lead never settles high-risk work this way.

All but the first need the [opt-in features](#delegate-check-review-and-merge). [How they are built](architecture/team-work.md)

Once the team is on, risk decides what gets checked: high-risk work always, normal work when it changed files in a project, low-risk work only as a sample. You set how large that sample is.

What a bot is sent before it reads a simple question, in estimated tokens:

| | Before | Now | |
| --- | --- | --- | --- |
| Claude Code | 27,800 | 11,600 | **58% smaller** |
| Codex | 25,200 | 15,500 | **39% smaller** |
| OpenCode | 27,600 | 16,200 | **41% smaller** |
| API engine | 15,800 | 7,100 | **55% smaller** |

A bill falls by much less, because most of this text is read from a cheap cache. [All figures](benchmarks.md)

## Connected apps

Hattera holds the connection, not the engine. An engine gets an address of Hattera's own that is good for the bot's turn; the app's address, command and sign-in stay in Hattera.

```mermaid
flowchart LR
    a["Bot on<br/>Claude Code"] --> gate["<b>Hattera</b><br/>May this bot use<br/>this app now?"]
    b["Bot on<br/>Codex"] --> gate
    c["Bot on any<br/>other engine"] --> gate
    gate --> web["App at an address"]
    gate --> prog["App that runs as a<br/>program on your computer"]
    classDef accent stroke:#c2453b,stroke-width:2px
    class gate accent
```

1. Open **Plugins** and press **Connect** on Notion, Linear, Sentry, Jira, Todoist, PostHog, Stripe, Airtable, Zapier or Whop, then sign in to the app in your browser. GitHub, Slack, HubSpot, Asana, Dropbox, X and Google's apps (Gmail, Calendar, Drive, Docs, Sheets) first need an app you register there once; the **i** on the card shows how. For any other app, choose **MCP servers** there and add a server by its address or by a command.
2. Every bot can use it, also the ones you make later. To limit it, leave bots out. Bots that another bot made, and bots you imported, start without it.
3. Each call is checked when it arrives and again before it leaves. Take the app away from a bot, or edit or remove it, and that acts at once, also in the middle of a turn.

Each app has a helper process of its own, so one that crashes does not take the others with it. When an app cannot be reached, the bot goes on without it. Connecting apps through Composio is possible and never required. More in the [MCP guide](custom-mcp-servers.md).

## Routines

Make a routine in the form, or ask a bot for one: "Prepare a report at 9 am on the first of every month." A routine says when, who and what, and the form shows its next five runs.

- **In the form, turning on is a step of its own.** Saving does not start anything.
- **What you turned on is what runs.** Each run is compared with it first. If something differs, the routine goes on hold and says what changed.
- **Versions.** A change that waits for you leaves the running version alone. You can go back to an earlier one with one click.
- **Archiving a bot** switches its routines and webhooks off. After you restore it, one button switches those on again.

The schedule runs inside Hattera, so Hattera has to be running. More in the [schedules guide](routine-schedules.md).

## Changes a bot makes by itself

Bots can change things that last, such as a skill, or a teammate's profile or model. In a room, or while bots work with each other, nobody has to click a card for each one:

1. The change is saved but not used yet.
2. Fixed rules keep some changes for you, such as a model that charges for each use, or who leads a team.
3. For the rest, one separate model call compares the change with what was asked. It runs on the engine the bot already uses.
4. If it fits, it is put to use, and you get a notice with **Undo**. If it does not, or nothing answers, the old version stays and you see why.

This covers Hattera's own bots, skills and rooms. Files and commands follow the approval level you set for the bot.

## When something is interrupted

- **A dropped connection or a sleeping laptop:** the bot tries again by itself as long as nothing has happened yet. If the turn has to end, the message names the side that did not answer.
- **A restart in the middle of a turn:** the chat, the bot and **Needs you** say what was cut off. An action whose answer never came is marked as one that may or may not have been carried out, and Hattera does not repeat it by itself.
- **Needs you** is the one list of what waits for you: questions, approvals, failures and results.

## Delegate, check, review and merge

These features are off until you turn them on under **Settings, Model routing**: for everyone, or for one team of bots, whose own choice always wins. Hattera asks for a restart the first time. Turning routing off works at once.

With it on, a lead can:

- **Delegate** a piece of work by saying how hard it is. Hattera picks the model, and records which one was asked for and which one ran.
- **Run checks** from project test commands, set on the project page in Settings, and report each result as passed, failed, not run or unchecked.
- **Request a risk-based review** that can send blocking findings back for rework. A bot never reviews its own work. The check goes to a model at least as strong as the work needs, and lower only when nothing there can run: another maker's first, then another model, and the same model on another bot only when no other can. The result says when that happened.
- **Merge** its finished pieces: Hattera itself merges the slice worktrees and runs the project's checks after each merge.
- **Go on at a limit.** When an account reaches its limit, the next model in the level takes over, also from another provider. The model that did the work fixes what a check finds; when that fails a check too, the work can move up a level.

## When to use a team

Hattera runs a single bot just as well, and you choose for each job.

| A single bot | A team |
| --- | --- |
| The job is small, and you will look at the result yourself | A mistake could go unseen and cost you later |
| Speed and price matter most | You want to hand the work over completely |
| | You want a model from another maker to review it |

## How Hattera picks a model

There are five levels: very easy, easy, normal, hard and extra hard. Each is an ordered list of models from any provider you use, and may be empty.

- **Hattera drafts the levels** from the models your accounts offer. You accept the draft or move models under **Settings, Model routing**. What you placed is never moved.
- **The lead says how hard the work is,** not which model. The first model of that level that can run now gets it.
- **Only models in your levels get work,** once a level has one. When all of them are at a limit that ends within six hours, the work waits. You can still pick any model yourself for a conversation, also one in no level.
- **The two easy levels are used only when something will check the result,** and high-risk work never goes below normal.
- **An account that charges for each use** waits for your yes first, once per account. So does one where Hattera cannot tell.
- **New models** join a level with a notice and Undo, or wait for you if you prefer to be asked.

Hattera counts a result as good only when a check or another bot's review passed. Work that nobody checked is marked that way.

<details>
<summary>How a delegated result moves through checks and review</summary>

```mermaid
flowchart TB
    lead["Lead"] --> handoff["Teammate"] --> work["Result"]
    work -->|checks| checks["Check status"]
    work -->|no check| policy["Review policy"]
    checks --> policy
    policy -->|due| review["Review"]
    policy -->|not due| outcome["Outcome"]
    review -->|findings| rework["Rework"]
    rework -->|within limit| review
    review -->|no findings| outcome
    outcome --> lead
    classDef hub fill:#c2453b,stroke:#922e28,color:#ffffff
    class lead hub
```

</details>

## Memory compared with other tools

Hattera's difference is where the notes belong. They are tied to the bot, so a change of engine under it leaves them in place.

From each product's documentation:

| | Where memory lives | Who writes it | How you manage it |
| --- | --- | --- | --- |
| **Hattera** | Markdown files in the bot's own folder | You, the bot, and capture from eligible 1:1 chats (can be switched off) | Editor, change journal with diffs, one-click undo where the earlier text is kept |
| **Claude Code** | `CLAUDE.md` (it can also read `AGENTS.md`); auto memory under `~/.claude/projects/<project>/memory/` [1] | You, and Claude's auto memory, on by default in local sessions [1] | `/memory` to browse and open memory files and to toggle auto memory [1] |
| **Codex CLI** | `AGENTS.md` instructions [2]; a separate Memories feature [3] | You edit instructions; memory generation and memory use have separate settings [3] | Settings in the config file; a memory unused for 30 days (default) becomes ineligible for consolidation [3] |
| **Gemini CLI** | `GEMINI.md` (global, repo) and private per-project memory [4], [5] | You, and experimental Auto Memory, which only proposes patches [5] | `/memory show` [8]; review diffs in `/memory inbox` before anything is applied [5] |
| **Cursor** | Per-project Memories, managed in Settings [6]; team rules [7] | Memories are generated in the background, with your approval [6] | Settings [6]; admins centrally manage team rules [7] |

The pages cited above do not describe how those tools' memory behaves across a model or engine change.

<sub>Sources: [1] [Claude Code memory](https://code.claude.com/docs/en/memory) · [2] [Codex prompting guide](https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide) · [3] [Codex configuration reference](https://developers.openai.com/codex/config-reference/) · [4] [Gemini CLI memory files](https://geminicli.com/docs/tools/memory/) · [5] [Gemini CLI Auto Memory](https://geminicli.com/docs/cli/auto-memory/) · [6] [Cursor changelog: Memories](https://cursor.com/changelog/page/16) · [7] [Cursor 2.0 changelog](https://cursor.com/changelog/2-0) · [8] [Gemini CLI memory management](https://geminicli.com/docs/cli/tutorials/memory-management/)</sub>

<sub>Compared from each product's documentation on 26 December 2026. This compares documented features, not measured recall. Cursor's site now presents it as Grok Build; the cited Memories entries are from its 2025 changelog. The Gemini CLI pages carry a notice that Antigravity CLI replaced it for unpaid-tier and Google One users on 18 June 2026. Hattera's side is described in [the memory guide](memory.md).</sub>

[1]: https://code.claude.com/docs/en/memory
[2]: https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide
[3]: https://developers.openai.com/codex/config-reference/
[4]: https://geminicli.com/docs/tools/memory/
[5]: https://geminicli.com/docs/cli/auto-memory/
[6]: https://cursor.com/changelog/page/16
[7]: https://cursor.com/changelog/2-0
[8]: https://geminicli.com/docs/cli/tutorials/memory-management/

## Limits and fine print

- **A remote provider receives the data sent to it.** Shared bot work runs on its owner's installation. See [how shared execution works](verification/shared-execution.md).
- **Registered is not signed in.** Each engine needs its own install or sign-in on your machine.
- **Approvals are the provider's.** Hattera does not judge a command or a file edit itself. See [approval levels](approval-levels.md).
- **A check can be wrong.** The comparison of a bot's own changes is one model call. That is why each one keeps the old version and has Undo.
- **Undo is best effort.** Turn snapshots are a convenience: if git fails on a folder, snapshots stop for that bot for the rest of the session.
- **Memory capture is selective.** It reads one-to-one chats only. Rooms, failed turns and turns started by other bots or by Hattera itself are skipped, and a forced quit can lose a capture that was still pending. Hattera does not promise that a given fact is captured.
- **Some journal entries cannot be undone:** those whose earlier text held a credential, and those whose earlier text was too large to keep.
- **The size limit applies to what loads.** Only the first 200 lines or 24,000 bytes of `MEMORY.md` load. Hand-written lines, health and safety facts and manual edits are never moved out, so the file can exceed the limit.
- **Memory upkeep sends text to a provider.** Capture, organizing and the contradiction check send note text to the provider the bot already uses, or with model routing on to the model the router picks from your accounts. They need an engine with a one-shot text call; on others, such as pi, only expiry and exact-duplicate cleanup run.
- **Other engines keep their own memory.** Hattera currently asks only Claude Code to leave its own auto memory off.
- **You can turn memory off** per bot, and memory upkeep separately. Existing files stay for review.

Read the full [memory guide](memory.md).
