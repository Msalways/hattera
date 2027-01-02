<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**Run the coding agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team of bots that keep their memory when you switch models.**

One bot does the work. Another one checks it. You get one answer that says what was checked.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![Node.js 24 or later](https://img.shields.io/badge/node-24%2B-3c873a)](#get-started) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Get started](#get-started) | [Why a team](#why-a-team) | [What it costs](#what-it-costs-measured) | [What you can do](#what-you-can-do) | [How it works](#how-it-works) | [Limits](#engines-hattera-can-run) | [Docs](#docs)

<img src="docs/screenshots/readme-checked-answer.jpg" width="900" alt="The lead's answer in Hattera: Bea built a product search, Cas found a bug in the first version, Bea fixed it, and Cas approved the second version. It asks whether to merge.">

<sub>A real job from our tests, shown again in the current app with the bots' own words. It took 3 minutes and cost $0.58 at list price.</sub>

</div>

- **It uses what you have.** Your own CLIs, subscriptions and API keys, across 20 engines.
- **It runs on your computer.** Your bots, chats and notes stay in a folder of your own.
- **Every bot has its own job.** Its own engine, model, instructions, folder and memory, so the builder can be Claude Code and the checker Codex.
- **Memory belongs to the bot, not the model.** Switch the model and it still knows what it knew.
- **We publish what it costs,** also where one agent alone is the better choice. [See the figures](#what-it-costs-measured)

## Get started

**You need** [Node.js](https://nodejs.org/) 24 or later on macOS, Linux or Windows, and one AI provider: a CLI such as Claude Code or Codex that you are signed in to, or an API key. For work on code you also need Git.

**1. Install and start**

```sh
npm install -g hattera
hattera web
```

Your browser opens with Hattera in it. To try it without installing, run `npx hattera@latest web`.

**2. Follow the three welcome screens**

Hattera looks for the providers you are already signed in to and shows them as **Ready**. You give your first bot a name, and you can start to chat. To add more providers later, go to **Settings, Bots and models**.

**3. Give it something real**

With two providers, this shows the idea quickly:

1. Create one bot on each, for example one on Claude Code and one on Codex.
2. Create a room with both. Set its **Working folder** to a repository, and the default responder to **Everyone responds**.
3. Make a small change in that repository and ask: "Review my uncommitted changes. List bugs and risks, most serious first."
4. Compare the two. Where they disagree is where to look first.

New bots start on **Ask for approval**: file edits and commands wait for your yes.

**4. Turn on the team that checks itself**

This part is off until you want it, because it costs more.

1. Go to **Settings, Bots and models, Model routing** and switch on **Everyone**. Restart when Hattera asks.
2. Look at the levels from very easy to extra hard. Hattera drafts them from your models; move what you like.
3. Further down on the same page, under **Projects**, add your repository and the command that runs its tests.
4. Ask a bot for something, and add: "Have one teammate build it and another one check it."

[How delegating, checking and merging work](#opt-in-delegate-check-review-and-merge)

### Everyday commands

| Command | What it does |
| --- | --- |
| `hattera web` | Starts Hattera, or opens it when it is already running. It keeps running when you close the terminal. |
| `hattera open` | Signs this computer's browser in again. |
| `hattera stop` | Stops it. Your work is kept. |
| `npm install -g hattera@latest` | Updates it. Then run `hattera stop` and `hattera web`. |
| `npm uninstall -g hattera` | Removes the program. Your data stays until you delete it yourself. |
| `hattera --help` | Lists the rest, such as running it as a server of your own. |

### Or run it in Docker

Useful when you do not want to install Node.js, or want Hattera apart from your own files. You need Git and Docker with Compose.

```sh
git clone https://github.com/Msalways/hattera.git
cd hattera
docker compose up -d --build
docker compose logs omb | grep "setup code"
```

Open `http://localhost:8080/pair` in your browser and enter the code from the last command. It works once, for an hour. The first build takes several minutes. If the last command shows nothing yet, run it again a few seconds later.

- **Sign in to your providers inside Hattera,** under **Settings, Bots and models**. The sign-ins on your own computer are not visible in the container. Claude Code, Codex, OpenCode and Cline are already in it.
- **Bots see only the container's files.** To let them work on a project, clone it there, or mount its folder in `compose.yaml`.
- **Your data** is in a Docker volume. `docker compose down` keeps it, `docker compose down -v` deletes it.
- **To update:** `git pull`, then `docker compose up -d --build`.

Other ports, GitHub sign-in and Tailscale: [Docker on your computer](deploy/local/README.md). A server with its own domain and HTTPS: [self-hosting](docs/self-hosting.md#docker-with-https-on-your-own-domain).

### On your phone

The phone app is in development. For now, use Hattera in the browser on your computer.

### Where your data is, and what leaves your computer

- **Your data** is in `~/.hattera`. An older `~/.openmausbot` is used as it is. Folders for coding jobs are in `~/Hattera/worktrees`, and on Windows in `%LOCALAPPDATA%\Hattera\wt`.
- **API keys you enter** are in `config.json` in that folder, as plain text that only your user can read on macOS and Linux. Sign-ins of a CLI stay with that CLI.
- **What you send to a bot goes to that bot's provider,** as it does when you use the provider directly.
- **Hattera sends no usage statistics.**
- Hattera fetches a public list of models and prices from models.dev about twice a day.

<details>
<summary>Something does not work?</summary>

- **`hattera: command not found`:** npm's folder for global programs is not in your PATH. `npx hattera@latest web` works without it.
- **It asks for a newer Node.js:** `node --version` has to say 24 or higher.
- **A provider says "Needs setup":** sign in with that provider's own CLI in a terminal, then press **Check again** in **Settings, Bots and models**. Or press **Set up** there.
- **The browser is not signed in:** run `hattera open` while no bot is working.
- **The port is taken:** `hattera web --port 8899`, or any other free port.
- **A bot waits and nothing happens:** look under **Needs you**. Questions and approvals are listed there.

More in the [setup guide](docs/cli-onboarding.md). For a server that is always on, see [self-hosting](docs/self-hosting.md).

</details>

## Why a team

An agent that checks its own work knows all its reasons for doing it that way. So it tends to defend the work, and to miss what a fresh pair of eyes sees. In Hattera, the bot that checks is never the one that made the work.

```mermaid
flowchart LR
    you(["You"]) --> lead["<b>Lead</b><br/>hands the work out"]
    lead --> build["<b>Builder</b><br/>does it"]
    build --> check["<b>Checker</b><br/>another bot,<br/>in its own chat"]
    check -->|"a fault"| build
    check -->|"passed"| lead
    lead --> back(["The result, and<br/>what was checked"])
    classDef accent stroke:#c2453b,stroke-width:2px
    class check accent
```

**What happened in the picture above.** The job was a product search that ignores capitals and accents.

1. Bea, on Haiku 5.5, built it. All 20 tests passed.
2. Cas, on Sonnet 5.6, sent it back. Greek words could be missed, because one letter is written differently at the end of a word. None of the tests looked for that.
3. Bea fixed it, Cas approved the second version, and the lead, on Opus 5.6, reported it together with what you might not expect.

**And what it does not prove.** Opus 5.6 alone got this letter right both times, for $0.12. In 3 of our 15 team runs of this job, the same slip got past the check. A second pair of eyes finds more. It does not find everything.

### One bot or a team?

| Use one bot when | Use a team when |
| --- | --- |
| the job is small and you will look at the result yourself | a mistake could go unseen and cost you later |
| you want it fast and cheap | you want to hand it over and walk away |
| | you want a model from another maker to look at it |

Both work in Hattera, next to each other. Once the team is on, risk decides what gets checked: high-risk work always, normal work when it changed files in a project, low-risk work only as a sample. You can change that for each role.

## What it costs, measured

These are our own tests, also where Hattera does worse. Prices are list prices. On a subscription you pay with your plan's limit instead.

### Small jobs: one agent is cheaper

| Job | Claude Code alone, Opus 5.6 | Hattera team, Opus 5.6 as lead |
| --- | --- | --- |
| Rename a function everywhere | $0.06 | $0.26 |
| Add a search that ignores accents | $0.12 | $0.59 |
| Find the cheapest way to use vouchers | $0.32 | $1.51 |

A team costs **four to five times as much** here, and takes longer. Every finished run passed our hidden checks, on both sides, so on jobs this small the second pair of eyes bought nothing those checks could see. One more team run of the voucher job did not finish: it reached the test's limit of $2.

### A larger app: fewer tokens, not a lower price

A notebook app of seven modules and a server, built from a spec and then changed.

| | Claude Code alone, Sonnet 5.6 | Team, routing off, Sonnet 5.6 | Team, routing on, two runs |
| --- | --- | --- | --- |
| Hidden checks | all passed | all passed | all passed |
| Tokens | 0.87M | 10.75M | **3.51M** and **6.55M** |
| List price | **$1.00** | $5.67 | $8.61 and $11.49 |

- **Routing used 39 and 67% fewer tokens than the same team without it.** It cost more, because the strongest model did the hard part and every check. The run without routing is of an older version.
- **What the extra money bought:** the team's reviews found three faults that the hidden checks missed and that were still in the app one agent had built alone. The cases come from the team's own reviews, so they favour the team. In a separate test of merging, the newest team runs and the single agent did equally well.

### What a bot is sent before it reads your question

Instructions and tools go along with every step. We cut them for one simple question:

| | Before | Now | |
| --- | --- | --- | --- |
| Claude Code | 27,800 | 11,600 | **58% smaller** |
| Codex | 25,200 | 15,500 | **39% smaller** |
| OpenCode | 27,600 | 16,200 | **41% smaller** |
| API engine | 15,800 | 7,100 | **55% smaller** |

Claude Code without Hattera sends about 12,850. These are estimates of size (characters divided by four), not a bill. A bill falls by much less, because most of this text is read from a cheap cache.

**What we have not shown:** all paid runs used Claude models, with one or two runs for each job. That is a direction, not proof. Teams of several makers have not been measured yet. [All figures, and what each test leaves out](docs/benchmarks.md)

## How Hattera keeps the work small

New since 3.2.0. Each of these removes work that added nothing to the result.

- **A bot is shown what its role needs.** The rest waits in a menu it can open. Your own skills and connected apps stay.
- **The bot that did the work fixes it first,** in the same chat, so nothing has to be read again. Only a second failure moves the work to a stronger model.
- **Finished work is read once.** The lead gets one full report for each job. When the change is small, it is in the report.
- **Helpers do the looking up.** They search many files and bring back a short answer, so the files stay out of the bot's own chat. They only read.
- **"Small" does not mean "easy".** The lead rates work by what can go wrong unseen. When such work keeps coming back wrong from a model, Hattera starts it a level higher, and lowers it again when it goes well. You can undo that.
- **The check fits the risk.** For easy work whose tests passed, the lead can be the second reader. About 1 in 10 of those still goes to another bot, to find out whether that is enough. The lead never settles high-risk work this way.

All but the first need the [opt-in features](#opt-in-delegate-check-review-and-merge).

### What we took from SMAT, and what we did not

[SMAT](https://delicatenorman.github.io/SMAT/) (Self-Managing Agent Teams, [paper](https://arxiv.org/abs/2612.34628), December 2026) is research on teams of agents that organize themselves. Hattera is not an implementation of it. We took three ideas:

| Idea in the paper | In Hattera |
| --- | --- |
| A team starts small and grows with the work | A bot starts with a few helpers and adds more from what their answers show |
| Shared notes are corrected, not piled up | A question asked again replaces the old answer, and Hattera marks what was built on it |
| The next step follows from the last one | The fix stays with the same bot until it fails again, and levels move with results |

**We left out its main idea, a team without a lead.** In Hattera somebody has to answer for the result, so there is a lead, and roles stay fixed.

The single record for each job follows another paper, [Handoff Debt](https://arxiv.org/abs/2606.02875): an agent that takes over work needs far fewer tokens when it is told what came before.

The results in those papers are theirs. We have not repeated them, and the figures above are only our own.

## What you can do

- **Hand a task to a lead.** A Chief of Staff assigns pieces to teammate bots on different engines and brings back what they report.
- **Get a second engine's opinion.** Put two bots on different engines in one room, point the room at your repo, and have both review the same change.
- **Switch models without starting over.** Move a bot from Claude Code to Codex and it keeps its notes. Open them in any editor.
- **Work in a project folder.** A chat in a folder gets Changes and Terminal tabs, and Hattera snapshots the folder before each turn so you can undo that turn's file changes.
- **Set how much each bot may do.** Approval levels are the provider's own permission modes, passed through. A Chief's level carries down to the work it delegates, and only ever raises it.
- **Connect an app once, for every engine.** Connect it, and every bot can use it, in chats, rooms and routines. You can limit it to some bots. It works the same for a bot on Claude Code, Codex or any other engine.
- **Schedule a Routine.** Run a bot every morning, for example to summarize overnight commits or to remind you of birthdays, while Hattera is running.
- **Walk away.** After a dropped connection the bot tries again. After a restart, Hattera tells you what was cut off.
- **Share one bot over Tailscale.** Let a colleague use a bot you select. The work runs on your installation, and you can approve each request.
- **Beyond code,** attach files and work with documents, SQL, tables and charts, add skills, and set up voice replies. The built-in browser is experimental and stays off until you enable it.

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

1. Open **Plugins** and press **Connect** on Notion, Linear, Sentry, Jira, Todoist, PostHog, Stripe, Airtable, Zapier or Whop, then sign in to the app in your browser. GitHub, Slack, HubSpot, Asana, Dropbox, X and Google's apps (Gmail, Calendar, Drive, Docs, Sheets) first need an app you register there once; the **i** on the card shows how. For any other app, choose **MCP servers** there and add a server by its address or by a command.
2. Every bot can use it, also the ones you make later. To limit it, leave bots out.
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

Hattera's difference is where the notes belong. They are tied to the bot, so a change of engine under it leaves them in place.

<details>
<summary>How that compares with Claude Code, Codex, Gemini CLI and Cursor</summary>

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

<sub>Compared from each product's documentation on 26 December 2026. This compares documented features, not measured recall. Cursor's site now presents it as Grok Build; the cited Memories entries are from its 2025 changelog. The Gemini CLI pages carry a notice that Antigravity CLI replaced it for unpaid-tier and Google One users on 18 June 2026. Hattera's side is described in [the memory guide](docs/memory.md).</sub>

</details>

[1]: https://code.claude.com/docs/en/memory
[2]: https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide
[3]: https://developers.openai.com/codex/config-reference/
[4]: https://geminicli.com/docs/tools/memory/
[5]: https://geminicli.com/docs/cli/auto-memory/
[6]: https://cursor.com/changelog/page/16
[7]: https://cursor.com/changelog/2-0
[8]: https://geminicli.com/docs/cli/tutorials/memory-management/

## Opt-in: delegate, check, review and merge

These features are off until you turn them on under **Settings, Model routing**: for everyone, or for one team of bots, whose own choice always wins. Hattera asks for a restart the first time. Turning routing off works at once.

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

## What's new

**Since 3.2.0:** the smaller start, fixes in the same chat, helpers, levels that learn from results, and checks that fit the risk. [How they work](#how-hattera-keeps-the-work-small)

**In 3.2.0:**

- **One connection per app, for every engine,** for all your bots or only some. [How it works](#connected-apps)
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

## Docs

- **Start:** [setup in the terminal](docs/cli-onboarding.md), [self-hosting](docs/self-hosting.md), [on a VPS](docs/deploy-vps.md)
- **Use:** [memory](docs/memory.md), [approval levels](docs/approval-levels.md), [MCP servers](docs/custom-mcp-servers.md), [schedules](docs/routine-schedules.md)
- **Check us:** [benchmarks](docs/benchmarks.md), [providers](docs/verification/provider-coverage.md), [shared execution](docs/verification/shared-execution.md)
- **Take part:** [contributing](CONTRIBUTING.md), [security policy](SECURITY.md)

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
