<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**Run the coding agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team of bots that keep their memory when you switch models.**

A lead bot hands work to teammates on other engines, and each bot's notes stay with the bot, not the engine. Hattera is an app on your own computer that uses the CLIs and accounts you already have.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Try it](#try-it) | [What you can do](#what-you-can-do) | [Memory](#how-hattera-remembers) | [How it works](#how-it-works) | [What's new](#whats-new-in-this-release) | [Opt-in features](#opt-in-delegate-check-review-and-merge)

</div>

## Try it

With Node.js 24 or later and npm, start Hattera and open the address it prints:

```sh
npm exec --yes --package=hattera@latest -- hattera web --cli-only
```

Connect a provider, then send your bot a task. The local runtime keeps running after the command exits.

<details>
<summary>Stop Hattera</summary>

```sh
npm exec --yes --package=hattera@latest -- hattera stop
```

</details>

## A team made of the agents you already use

Every bot has its own engine, model, instructions, folder and memory. Make one bot the **Chief of Staff** and it sees the teammates it can reach, hands each a piece of the job, and gets their results back in its own conversation.

```mermaid
flowchart TB
    you(["You"]) --> lead["Lead bot<br/>Chief of Staff"]
    lead --> a["Bot on<br/>Claude Code"]
    lead --> b["Bot on<br/>Codex"]
    lead --> c["Bot on<br/>Gemini CLI"]
    a --> back["Results return<br/>to the lead"]
    b --> back
    c --> back
    back --> you
    classDef accent stroke:#c2453b,stroke-width:2px
    class lead accent
```

Hattera registers 20 engines: three native CLI agents, eleven ACP agents and six API providers. Each still needs its own install or sign-in on your machine. The [full list](#engines-hattera-can-run) is below.

## What you can do

- **Hand a task to a lead.** A Chief of Staff assigns pieces to teammate bots on different engines and brings back what they report.
- **Get a second engine's opinion.** Put two bots on different engines in one room, point the room at your repo, and have both review the same change.
- **Switch models without starting over.** Move a bot from Claude Code to Codex and it keeps its notes. Open them in any editor.
- **Work in a project folder.** A chat in a folder gets Changes and Terminal tabs, and Hattera snapshots the folder before each turn so you can undo that turn's file changes.
- **Set how much each bot may do.** Approval levels are the provider's own permission modes, passed through. A Chief's level carries down to the work it delegates, and only ever raises it.
- **Connect an app once, for every engine.** Add an MCP server and choose which bots may use it. It works the same for a bot on Claude Code, Codex or any other engine.
- **Schedule a Routine.** Run a bot every morning, for example to summarize overnight commits or to remind you of birthdays, while Hattera is running.
- **Walk away.** After a dropped connection the bot tries again. After a restart, Hattera tells you what was cut off.
- **Share one bot over Tailscale.** Let a colleague use a bot you select. The work runs on your installation, and you can approve each request.
- **Beyond code,** attach files and work with documents, SQL, tables and charts, add skills, and set up voice replies. The built-in browser is experimental and stays off until you enable it.

### Try this first

1. Sign in to two engines you already use, such as Claude Code and Codex, under **Model providers and accounts**.
2. Create one bot on each engine.
3. Create a room with both bots. Set its **Working folder** to a repository, and set the default responder to **Everyone responds**.
4. Make a small change in that repository, then ask the room: "Review my uncommitted changes. List bugs and risks, most serious first."
5. Compare the two reviews. Where they disagree is where to look first.

Both bots start on **Ask for approval**, so file edits and commands wait for you.

## How it works

### Connected apps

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

1. Open **Plugins**, then **MCP servers**, and add a server by its address or by a command.
2. Choose which bots may use it. A new server starts with none.
3. Each call is checked when it arrives and again before it leaves. Take the app away from a bot, or edit or remove it, and that acts at once, also in the middle of a turn.

Each app has a helper process of its own, so one that crashes does not take the others with it. When an app cannot be reached, the bot goes on without it. Connecting apps through Composio is possible and never required. More in the [MCP guide](docs/custom-mcp-servers.md).

### Routines

Make a routine in the form, or ask a bot for one: "Prepare a report at 9 am on the first of every month." A routine says when, who and what, and the form shows its next five runs.

- **In the form, turning on is a step of its own.** Saving does not start anything.
- **What you turned on is what runs.** Each run is compared with it first. If something differs, the routine goes on hold and says what changed.
- **Versions.** A change that waits for you leaves the running version alone. You can go back to an earlier one with one click.
- **Archiving a bot** switches its routines and webhooks off. After you restore it, one button switches those on again.

The schedule runs inside Hattera, so Hattera has to be running. More in the [schedules guide](docs/routine-schedules.md).

### Changes a bot makes by itself

Bots can change things that last, such as a skill, or a teammate's profile or model. In a room, or while bots work with each other, nobody has to click a card for each one:

1. The change is saved but not used yet.
2. Fixed rules keep some changes for you, such as a model that charges for each use, or who leads a team.
3. For the rest, one separate model call compares the change with what was asked. It runs on the engine the bot already uses.
4. If it fits, it is put to use, and you get a notice with **Undo**. If it does not, or nothing answers, the old version stays and you see why.

This covers Hattera's own bots, skills and rooms. Files and commands follow the approval level you set for the bot.

### When something is interrupted

- **A dropped connection or a sleeping laptop:** the bot tries again by itself as long as nothing has happened yet. If the turn has to end, the message names the side that did not answer.
- **A restart in the middle of a turn:** the chat, the bot and **Needs you** say what was cut off. An action whose answer never came is marked as one that may or may not have been carried out, and Hattera does not repeat it by itself.
- **Needs you** is the one list of what waits for you: questions, approvals, failures and results.

## How Hattera remembers

Each bot keeps its memory as Markdown files in its own folder. Hattera loads the core notes before every reply, notices durable facts after a chat goes quiet, tidies nightly, and records changes in a journal you can undo from. Because the notes belong to the bot rather than the engine, switching its model or engine does not reset what it knows.

```mermaid
flowchart TB
    load["<b>Before a reply</b><br/>Core notes and recall"] --> reply["<b>The reply</b>"]
    reply --> capture["<b>After the chat goes quiet</b><br/>Capture facts"]
    capture --> tidy["<b>Nightly</b><br/>Tidy and journal"]
    tidy -.-> load
    classDef accent stroke:#c2453b,stroke-width:2px
    class load,tidy accent
```

How the approach compares, from each product's documentation:

| | Where memory lives | Who writes it | How you manage it |
| --- | --- | --- | --- |
| **Hattera** | Markdown files in the bot's own folder | You, the bot, and capture from eligible 1:1 chats (can be switched off) | Editor, change journal with diffs, one-click undo where the earlier text is kept |
| **Claude Code** | `CLAUDE.md` (it can also read `AGENTS.md`); auto memory under `~/.claude/projects/<project>/memory/` [1] | You, and Claude's auto memory, on by default in local sessions [1] | `/memory` to browse and open memory files and to toggle auto memory [1] |
| **Codex CLI** | `AGENTS.md` instructions [2]; a separate Memories feature [3] | You edit instructions; memory generation and memory use have separate settings [3] | Settings in the config file; a memory unused for 30 days (default) becomes ineligible for consolidation [3] |
| **Gemini CLI** | `GEMINI.md` (global, repo) and private per-project memory [4], [5] | You, and experimental Auto Memory, which only proposes patches [5] | `/memory show` [8]; review diffs in `/memory inbox` before anything is applied [5] |
| **Cursor** | Per-project Memories, managed in Settings [6]; team rules [7] | Memories are generated in the background, with your approval [6] | Settings [6]; admins centrally manage team rules [7] |

Hattera's difference is where the notes belong. They are tied to the bot, so a change of engine under it leaves them in place. The pages cited above do not describe how those tools' memory behaves across a model or engine change.

<sub>Sources: [1] [Claude Code memory](https://code.claude.com/docs/en/memory) · [2] [Codex prompting guide](https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide) · [3] [Codex configuration reference](https://developers.openai.com/codex/config-reference/) · [4] [Gemini CLI memory files](https://geminicli.com/docs/tools/memory/) · [5] [Gemini CLI Auto Memory](https://geminicli.com/docs/cli/auto-memory/) · [6] [Cursor changelog: Memories](https://cursor.com/changelog/page/16) · [7] [Cursor 2.0 changelog](https://cursor.com/changelog/2-0) · [8] [Gemini CLI memory management](https://geminicli.com/docs/cli/tutorials/memory-management/)</sub>

<sub>Compared from each product's documentation on 26 December 2026. This compares documented features, not measured recall. Cursor's site now presents it as Grok Build; the cited Memories entries are from its 2025 changelog. The Gemini CLI pages carry a notice that Antigravity CLI replaced it for unpaid-tier and Google One users on 18 June 2026. Hattera's side is described in [the memory guide](docs/memory.md).</sub>

[1]: https://code.claude.com/docs/en/memory
[2]: https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide
[3]: https://developers.openai.com/codex/config-reference/
[4]: https://geminicli.com/docs/tools/memory/
[5]: https://geminicli.com/docs/cli/auto-memory/
[6]: https://cursor.com/changelog/page/16
[7]: https://cursor.com/changelog/2-0
[8]: https://geminicli.com/docs/cli/tutorials/memory-management/

## What's new in this release

- **One connection per app, for every engine,** and you choose which bots get it. [How it works](#connected-apps)
- **One form for routines,** with versions, a separate step to turn them on, and a hold when something changed. [How it works](#routines)
- **Fewer cards.** A bot's lasting change is checked and can be undone, instead of waiting for a click. [How it works](#changes-a-bot-makes-by-itself)
- **Interruptions do not lose your work silently.** [How it works](#when-something-is-interrupted)
- **Models by difficulty, across providers,** and results that count only when something checked them, for the [opt-in features](#opt-in-delegate-check-review-and-merge).

**If you upgrade from 3.1.0:**

- Your bots keep the MCP servers they could reach. Only new servers and new bots start with none.
- A run started by a webhook now works with less: no commands, web, connected apps or bot memory, and it writes no files. It reads what came in, follows your instruction and reports in a conversation of its own.
- Routines that are on stay on. Those a bot had turned on are listed once for you to look at.
- If you use the opt-in features, the model tiers are replaced by five levels. Look at them once under **Settings, Model routing**.

[Everything since 3.1.0](https://github.com/Msalways/hattera/compare/v3.1.0...v3.2.0)

**Next:** routines that start when something happens in an app, setting those up by asking a bot, and going through many files one by one without forgetting any.

## Opt-in: delegate, check, review and merge

Everything above works on a default install. The features below are off until you turn them on under **Settings, Model routing**: for everyone, or for one team of bots, whose own choice always wins. Hattera asks for a restart the first time. Turning routing off works at once.

With it on, a lead can:

- **Delegate** a piece of work by saying how hard it is. Hattera picks the model, and records which one was asked for and which one ran.
- **Run checks** from project test commands, set on the project page in Settings, and report each result as passed, failed, not run or unchecked.
- **Request a risk-based review** that can send blocking findings back for rework. A bot never reviews its own work. The check goes to a model at least as strong as the work needs: another maker's first, then another model, and the same model on another bot only when no other can. The result says when that happened.
- **Merge** its finished pieces: Hattera itself merges the slice worktrees and runs the project's checks after each merge.
- **Go on at a limit.** When an account reaches its limit, the next model in the level takes over, also from another provider. The model that did the work fixes what a check finds; when that fails a check too, the work moves up a level.

### How Hattera picks a model

There are five levels: very easy, easy, normal, hard and extra hard. Each is an ordered list of models from any provider you use, and may be empty.

- **Hattera drafts the levels** from the models your accounts offer. You accept the draft or move models under **Settings, Model routing**. What you placed is never moved.
- **The lead says how hard the work is,** not which model. The first model of that level that can run now gets it.
- **Only models in your levels get work.** When all of them are at a limit that ends within six hours, the work waits. You can still pick any model yourself for a conversation, also one in no level.
- **The two easy levels are used only when something will check the result,** and high-risk work never goes below normal.
- **An account that charges for each use** waits for your yes first, once per account.
- **New models** join a level with a notice and Undo, or wait for you if you prefer to be asked.

Hattera counts a result as good only when a check or another bot's review passed. Work that nobody checked is marked that way.

### Measured: the same team, with and without routing

**The same app, with up to 67% fewer tokens.** A team of three bots (Chief, Builder, Verifier) built a web app of seven modules and a server from a spec, then changed it on request. Hidden checks scored both results. Without routing, every bot ran on Sonnet 5.6. With routing, Hattera picked the model for each job: Sonnet 5.6 or Opus 5.6 for the building, by how hard it was, and Opus 5.6 for every check.

| | Routing off | Routing on, best run | Routing on, other run |
| --- | --- | --- | --- |
| Hidden checks passed, build and change | 27 of 27, 37 of 37 | 27 of 27, 37 of 37 | 27 of 27, 37 of 37 |
| **All tokens** | **10.75M** | **3.51M (67% fewer)** | **6.55M (39% fewer)** |
| Read again from the engine's cache | 9.90M | 2.73M | 5.40M |
| New to the engine | 0.64M | 0.59M | 0.89M |
| Written by the models | 0.21M | 0.19M | 0.26M |

A routed piece of work starts in a fresh chat, so each step reads about 30% less. In the other run the lead also sent out two extra jobs over harmless review notes, 3.03M tokens. A change made since is meant to stop that. No run has measured it yet.

**What the reviews caught.** In both routed runs the Builder handed in the change as done, and the check sent it back over faults in merging two people's edits. After the fixes, neither finished app gave a silently wrong result in 124,096 generated merges.

**Shorter tool lists.** A bot with three plugins of 30 tools each read about 13,600 tokens of tool definitions at every step on Gemini CLI. It now reads about 5,200 (61% fewer): Hattera lists what fits and lets the bot search the rest. This is estimated from the size of recorded requests.

**What this does not show.** Fewer tokens is not a lower price here: at Anthropic's list prices the routed runs come to about 1.5 and 2 times the run without routing, because Opus does the hard work and the checks. These are two runs with routing (30 and 31 December 2026) and one without (29 December, on an earlier version whose bots had shorter instructions), with Claude models only. Every setup passes all hidden checks, so they do not show which does better work. This compares the team with itself, not with Claude Code alone. [The method, all figures, and how to run it yourself](evals/live/token-bench/README.md#results)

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

## Engines Hattera can run

<details>
<summary>Engine families and providers</summary>

| Engine family | Registered engines |
| --- | --- |
| Native CLI agents | Claude Code, Codex, pi |
| ACP agents | Grok CLI, Gemini CLI, Kimi CLI, Droid, Cursor, OpenCode, Qwen, Hermes, Cline, custom ACP, Antigravity |
| API providers | Grok API, OpenAI-compatible, MiniMax, Mistral, Cerebras, Groq |

Amazon Bedrock and Anthropic-compatible APIs are routes within the OpenAI-compatible driver. See [provider coverage](docs/verification/provider-coverage.md).

</details>

<details>
<summary>Limits and fine print</summary>

- **A remote provider receives the data sent to it.** Shared bot work runs on its owner's installation. See [how shared execution works](docs/verification/shared-execution.md).
- **Registered is not signed in.** Each engine needs its own install or sign-in on your machine.
- **Approvals are the provider's.** Hattera does not judge a command or a file edit itself. See [approval levels](docs/approval-levels.md).
- **A check can be wrong.** The comparison of a bot's own changes is one model call. That is why each one keeps the old version and has Undo.
- **Undo is best effort.** Turn snapshots are a convenience: if git fails on a folder, snapshots stop for that bot for the rest of the session.
- **Memory capture is selective.** It reads one-to-one chats only. Rooms, failed turns and turns started by other bots or by Hattera itself are skipped, and a forced quit can lose a capture that was still pending. Hattera does not promise that a given fact is captured.
- **Some journal entries cannot be undone:** those whose earlier text held a credential, and those whose earlier text was too large to keep.
- **The size limit applies to what loads.** Only the first 200 lines or 24,000 bytes of `MEMORY.md` load. Hand-written lines, health and safety facts and manual edits are never moved out, so the file can exceed the limit.
- **Memory upkeep sends text to a provider.** Capture, organizing and the contradiction check send note text to the provider the bot already uses. They need an engine with a one-shot text call; on others, such as pi, only expiry and exact-duplicate cleanup run.
- **Other engines keep their own memory.** Hattera currently asks only Claude Code to leave its own auto memory off.
- **You can turn memory off** per bot, and memory upkeep separately. Existing files stay for review.

Read the full [memory guide](docs/memory.md).

</details>

Docs: [memory](docs/memory.md) | [providers](docs/verification/provider-coverage.md) | [MCP servers](docs/custom-mcp-servers.md) | [schedules](docs/routine-schedules.md) | [approvals](docs/approval-levels.md) | [shared execution](docs/verification/shared-execution.md) | [development guide](CONTRIBUTING.md)

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
