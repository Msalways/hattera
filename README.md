<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

<h3>Your coding agent says it is done. Who checked?</h3>

**Run the coding agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team: one builds, another one checks, and each keeps its memory when you switch models.**

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![Node.js 24 or later](https://img.shields.io/badge/node-24%2B-3c873a)](#get-started) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Get started](#get-started) | [What changes for you](#what-changes-for-you) | [What it costs](#what-it-costs-measured) | [How it works](#how-it-works) | [Docs](#docs)

<img src="docs/screenshots/readme-checked-answer.jpg" width="900" alt="The lead's answer in Hattera: Bea built a product search, Cas found a bug in the first version, Bea fixed it, and Cas approved the second version. It asks whether to merge.">

<sub>A real job from our tests, shown again in the current app with the bots' own words. It took 3 minutes and cost $0.58 at list price.</sub>

</div>

## 63 tests passed. It was still broken.

We asked a team in Hattera for a change to a notebook app that two people can edit. In short, this is what happened:

1. **The builder:** done. All 63 tests pass.
2. **The checker, another bot:** no. When two people add the same line, it can be saved twice. And `ROUND(1.1*3, 15)` is not 3.3.
3. **The builder:** fixed.
4. **The checker:** not yet. It still happens when the page has a repeated line.
5. **The builder:** fixed. **The checker:** passed.

```mermaid
flowchart LR
    b1["Builder<br/>63 tests pass"] --> c1["<b>Checker</b><br/>two bugs"]
    c1 --> b2["Builder<br/>fixed"]
    b2 --> c2["<b>Checker</b><br/>one is still there"]
    c2 --> b3["Builder<br/>fixed again"]
    b3 --> c3(["Passed"])
    classDef accent stroke:#c2453b,stroke-width:2px
    class c1,c2 accent
```

One agent alone got the same job. It passed every hidden check we had, just like the team. **Both bugs were in its app.**

An agent that checks its own work knows all its reasons for doing it that way, so it tends to defend it. In Hattera, the bot that checks is never the one that made it.

**It is not free:** $6.57 for the team, $1.00 for the agent alone. That is one run of each, in our own test. [All figures, also where the team did worse](#what-it-costs-measured)

## What changes for you

- **You stop carrying messages between agents.** Give the job to a lead. It hands out the pieces, has the work checked where a mistake would hurt, and comes back with one answer that says what was checked.
- **You switch models, and the bot keeps its memory.** Its notes belong to the bot, not to the model. Move it from Claude Code to Codex and it still has them.
- **A plan at its limit does not have to stop the work.** With routing on, the next model takes over, also from another provider. ([opt-in](docs/guide.md#how-hattera-picks-a-model))
- **You connect an app once.** Every engine uses that one connection, in chats, rooms and routines.
- **You do not start from zero.** Hattera finds the rules, skills and notes in the AI tools you already use, and takes over what you tick. You can take it all out again.
- **You do not have to be there.** A routine starts in the morning, when a pull request opens in GitHub, when a task changes in Todoist, or from a webhook.
- **Your bots, chats and notes stay on your computer.** No usage statistics. It works with your own subscriptions and API keys, across 20 engines.

[Everything you can do with it](docs/guide.md#what-you-can-do)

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

<details>
<summary><b>Everyday commands</b>: open, stop, update, remove</summary>

| Command | What it does |
| --- | --- |
| `hattera web` | Starts Hattera, or opens it when it is already running. It keeps running when you close the terminal. |
| `hattera open` | Signs this computer's browser in again. |
| `hattera stop` | Stops it. Your work is kept. |
| `npm install -g hattera@latest` | Updates it. Then run `hattera stop` and `hattera web`. |
| `npm uninstall -g hattera` | Removes the program. Your data stays until you delete it yourself. |
| `hattera --help` | Lists the rest, such as running it as a server of your own. |

</details>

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

## What it costs, measured

Our own tests, at list prices. On a subscription you pay with your plan's limit instead.

| Job | One agent alone | Hattera team | What the team found on top |
| --- | --- | --- | --- |
| Rename a function everywhere | **$0.06** | $0.26 | nothing |
| Add a search that ignores accents | **$0.12** | $0.59 | nothing |
| Find the cheapest way to use vouchers | **$0.32** | $1.51 | nothing |
| Build a larger app, then change it | **$1.00** | $6.57 | **two bugs** |

<sub>Alone: Opus 5.6 for the three small jobs, Sonnet 5.6 for the larger app. In the team, Hattera picked the model by how hard the work was. Every finished run passed all its hidden checks.</sub>

**So do not use a team for everything.** Hattera runs one bot just as well, and you choose for each job:

| Use one bot when | Use a team when |
| --- | --- |
| the job is small and you will look at the result yourself | a mistake could go unseen and cost you later |
| you want it fast and cheap | you want to hand it over and walk away |
| | you want a model from another maker to look at it |

**Where the team did worse, or could not help:**

- In a later, harder test of merging, the team's larger app got 45 of 124,096 merges wrong, and the single agent's app none. Two newer team runs got none wrong either. They cost $8.61 and $11.49, because the strongest model did every check.
- A check can miss things. In 3 of 15 team runs of the search, the same slip with Greek words got past it.
- One more team run of the vouchers did not finish: it reached the test's limit of $2.

**What we have not shown:** all paid runs used Claude models, with one or two runs for each job. That is a direction, not proof. Teams of several makers have not been measured yet. [Every figure, and what each test leaves out](docs/benchmarks.md)

## How Hattera keeps the work small

A team wastes most when every bot reads everything again. So a bot is shown only what its role needs, the one that did the work fixes it in the same chat, helpers do the looking up and bring back a short answer, and the lead reads one report. For a simple question, what is sent before your words is now 39 to 58% smaller than before. That is an estimate of size, not of the bill. [How each of these works](docs/guide.md#how-hattera-keeps-the-work-small)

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

**How it remembers:** each bot keeps its memory as Markdown files in its own folder, which you can open in any editor. Hattera loads the core notes before every reply, notices what is worth keeping after a chat goes quiet, tidies at night, and lets you undo each change. [Compared with Claude Code, Codex, Gemini CLI and Cursor](docs/guide.md#memory-compared-with-other-tools)

How each part behaves when you use it, in full: [Hattera in depth](docs/guide.md).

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
