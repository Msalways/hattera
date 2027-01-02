<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**Run the coding agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team of bots that keep their memory when you switch models.**

One bot does the work. Another one checks it. You get one answer that says what was checked.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![Node.js 24 or later](https://img.shields.io/badge/node-24%2B-3c873a)](#get-started) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Get started](#get-started) | [Why a team](#why-a-team) | [What it costs](#what-it-costs-measured) | [What you can do](#what-you-can-do) | [How it works](#how-it-works) | [Docs](#docs)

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

[How delegating, checking and merging work](docs/guide.md#delegate-check-review-and-merge)

### Everyday commands

| Command | What it does |
| --- | --- |
| `hattera web` | Starts Hattera, or opens it when it is already running. It keeps running when you close the terminal. |
| `hattera open` | Signs this computer's browser in again. |
| `hattera stop` | Stops it. Your work is kept. |
| `npm install -g hattera@latest` | Updates it. Then run `hattera stop` and `hattera web`. |
| `npm uninstall -g hattera` | Removes the program. Your data stays until you delete it yourself. |
| `hattera --help` | Lists the rest, such as running it as a server of your own. |

<details>
<summary><b>Or run it in Docker</b></summary>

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

</details>

**On your phone:** the app is in development. For now, use Hattera in the browser on your computer.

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

Both work in Hattera, next to each other. Once the team is on, risk decides what gets checked: high-risk work always, normal work when it changed files in a project, low-risk work only as a sample. You set how large that sample is.

## What it costs, measured

**In short:** a team is worth it when a mistake could go unseen and cost you later, and when you want to hand the work over and walk away. For a small job you look at yourself, one bot is enough, and cheaper. Hattera does both.

These are our own tests, also where Hattera does worse. Prices are list prices. On a subscription you pay with your plan's limit instead.

### What a bot is sent before it reads your question

Instructions and tools go along with every step. We cut them for one simple question:

| | Before | Now | |
| --- | --- | --- | --- |
| Claude Code | 27,800 | 11,600 | **58% smaller** |
| Codex | 25,200 | 15,500 | **39% smaller** |
| OpenCode | 27,600 | 16,200 | **41% smaller** |
| API engine | 15,800 | 7,100 | **55% smaller** |

Claude Code without Hattera sends about 12,850. These are estimates of size (characters divided by four), not a bill. A bill falls by much less, because most of this text is read from a cheap cache.

### A larger app: the team caught and fixed what one agent left in

A notebook app of seven modules and a server, built from a spec and then changed. One agent alone and the team both passed all the hidden checks. In the team, this happened on the way:

1. The change was done, and all 63 of its own tests passed.
2. **The checker sent it back with two faults.** One of them wrote a line twice when two people had edited the same page.
3. It was fixed. **The second check found that the line could still come twice,** and sent it back again.
4. It was fixed again, and the third check passed it.

Afterwards we tried those cases on both finished apps:

| | Claude Code alone, Sonnet 5.6 | Hattera team, model picked by difficulty |
| --- | --- | --- |
| Two people add the same line | **written twice, without a warning** | right |
| The same, with a repeated line in the page | **wrong** | right |
| `ROUND(1.1*3, 15)` gives 3.3 | **wrong** | right |
| List price | **$1.00** | $6.57 |

**What you pay for is the checking.** One agent had no one to tell it about these. Two newer team runs, where the strongest model did every check, cost $8.61 and $11.49.

**What it does not prove.** It is one run of each, and the cases come from the team's own reviews, so they favour the team. In a later, harder test of merging, this team app got 45 of 124,096 merges wrong, and the single agent's app none. The newer team runs got none wrong either. [How routing changed tokens and price](docs/benchmarks.md#2-a-larger-app-built-and-then-changed)

### Small jobs: one agent is cheaper

| Job | Claude Code alone, Opus 5.6 | Hattera team, Opus 5.6 as lead |
| --- | --- | --- |
| Rename a function everywhere | $0.06 | $0.26 |
| Add a search that ignores accents | $0.12 | $0.59 |
| Find the cheapest way to use vouchers | $0.32 | $1.51 |

A team costs **four to five times as much** here, and takes longer. Every finished run passed our hidden checks, on both sides, so on jobs this small the second pair of eyes bought nothing those checks could see. One more team run of the voucher job did not finish: it reached the test's limit of $2.

**What we have not shown:** all paid runs used Claude models, with one or two runs for each job. That is a direction, not proof. Teams of several makers have not been measured yet. [All figures, and what each test leaves out](docs/benchmarks.md)

## How Hattera keeps the work small

Each of these removes work that added nothing to the result.

- **A bot is shown what its role needs.** The rest waits in a menu it can open. Your own skills and connected apps stay.
- **The bot that did the work fixes it first,** in the same chat, so nothing has to be read again. When it fails a second check, the work can move to a stronger model.
- **Finished work is read once.** The lead gets one full report for each job. When the change is small, it is in the report.
- **Helpers do the looking up.** They search many files and bring back a short answer, so the files stay out of the bot's own chat. They only read.
- **"Small" does not mean "easy".** The lead rates work by what can go wrong unseen. When such work keeps coming back wrong from a model, Hattera starts it a level higher, and lowers it again when it goes well. You can undo that.
- **The check fits the risk.** For easy work whose tests passed, the lead can be the second reader. About 1 in 10 of those still goes to another bot, to find out whether that is enough. The lead never settles high-risk work this way.

All but the first need the [opt-in features](docs/guide.md#delegate-check-review-and-merge). [How they are built](docs/architecture/team-work.md)

### What we took from SMAT, and what we did not

[SMAT](https://delicatenorman.github.io/SMAT/) (Self-Managing Agent Teams, [paper](https://arxiv.org/abs/2612.34628), December 2026) is research on teams of agents that organize themselves. Hattera is not an implementation of it. We took three ideas:

| Idea in the paper | In Hattera |
| --- | --- |
| A team starts small and grows with the work | A bot starts with a few helpers and adds more from what their answers show |
| Shared notes are corrected, not piled up | A question asked again replaces the old answer, and Hattera marks what was built on it |
| The next step follows from the last one | The fix stays with the same bot until it fails again, and levels move with results |

**We left out its main idea, a team without a lead.** In Hattera somebody has to answer for the result, so there is a lead, and roles stay fixed.

The single record for each job follows another paper, [Handoff Debt](https://arxiv.org/abs/2606.02875): an agent that takes over work needs far fewer tokens when it is told what came before.

The results in those papers are theirs. We have not repeated them, and the figures above are only our own. **[Idea by idea, with the code for each](docs/architecture/helpers-and-smat.md)**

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

## How it works

```mermaid
flowchart LR
    you(["You"]) --> bot["<b>A bot</b><br/>its own job,<br/>memory and folder"]
    bot --> h["<b>Hattera</b><br/>puts together what<br/>this turn needs"]
    mem[("Memory")] --> h
    apps["Connected apps"] --> h
    h --> engine["Claude Code, Codex,<br/>an API model, ..."]
    engine --> answer(["Answer"])
    answer -.->|"what is worth<br/>keeping"| mem
    h -.->|"opt-in"| team["A teammate builds,<br/>another one checks"]
    team -.-> answer
    classDef accent stroke:#c2453b,stroke-width:2px
    class h accent
```

The engine does the thinking. Hattera keeps what has to outlive one engine or one chat: the memory, the connections, the schedule, and the record of who checked what.

**For developers:** each page has a diagram, the steps in order, the files that do them, and the known limits.

| Part | In one line |
| --- | --- |
| [Overview](docs/architecture/README.md) | The parts, and how they fit together |
| [A turn](docs/architecture/a-turn.md) | One message, from the browser to the saved answer |
| [Memory](docs/architecture/memory.md) | What is loaded, recalled, noticed and tidied |
| [Routing](docs/architecture/routing.md) | How a level and a model are picked, and what happens at a limit |
| [Team work](docs/architecture/team-work.md) | Hand over, build, check, fix, merge |
| [Helpers and SMAT](docs/architecture/helpers-and-smat.md) | How helpers share notes, and what comes from the paper |
| [Connected apps](docs/architecture/connected-apps.md) | One connection for every engine |
| [Routines](docs/architecture/routines.md) | What starts them, and what puts them on hold |

How each part behaves when you use it, in full: [Hattera in depth](docs/guide.md).

## How Hattera remembers

Each bot keeps its memory as Markdown files in its own folder. Hattera loads the core notes before every reply, notices durable facts after a chat goes quiet, tidies nightly, and records changes in a journal you can undo from. Because the notes belong to the bot and not to the engine, switching its model or engine does not reset what it knows.

[How that compares with Claude Code, Codex, Gemini CLI and Cursor](docs/guide.md#memory-compared-with-other-tools)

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

**Know before you rely on it:** approvals are the provider's own, a check can be wrong, undo is best effort, and memory capture is selective. [Limits and fine print](docs/guide.md#limits-and-fine-print)

## What's new

<!-- npm: version --><!-- The build writes the version here on npm. Write none by hand: the badge at the top follows npm. -->
What changed in each version, newest first: [changelog](CHANGELOG.md).

## Docs

- **Start:** [setup in the terminal](docs/cli-onboarding.md), [self-hosting](docs/self-hosting.md), [on a VPS](docs/deploy-vps.md)
- **Use:** [memory](docs/memory.md), [approval levels](docs/approval-levels.md), [MCP servers](docs/custom-mcp-servers.md), [schedules](docs/routine-schedules.md)
- **Look inside:** [architecture](docs/architecture/README.md), [Hattera in depth](docs/guide.md)
- **Check us:** [benchmarks](docs/benchmarks.md), [providers](docs/verification/provider-coverage.md), [shared execution](docs/verification/shared-execution.md)
- **Take part:** [contributing](CONTRIBUTING.md), [security policy](SECURITY.md)

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
