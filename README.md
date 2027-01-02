<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

<h3>One home for all your AI agents</h3>

**Run the AI agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team that gives each job to a model that fits, reviews each other's work, and keeps its memory when you switch.**

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![Node.js 24 or later](https://img.shields.io/badge/node-24%2B-3c873a)](#get-started) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Get started](#get-started) | [Teamwork](#teamwork-and-review) | [Model routing](#model-routing) | [Providers](#supported-engines) | [Architecture](#architecture) | [Documentation](#documentation)

<img src="docs/screenshots/readme-checked-answer.jpg" width="900" alt="The lead's answer in Hattera: Bea built a product search, Cas found a bug in the first version, Bea fixed it, and Cas approved the second version. It asks whether to merge.">

<sub>A real job from our tests, shown again in the current app with the bots' own words: built, reviewed, fixed and reviewed again in 3 minutes.</sub>

</div>

## Why Hattera

| | AI tools used separately | In Hattera |
| --- | --- | --- |
| **Memory** | Each tool keeps its own | Belongs to your bot, and stays when you change its model |
| **Apps** | Connected again in every tool | Connected once, for every engine |
| **Working together** | You copy messages from one to the other | Bots hand work to each other and report back |
| **Review** | You ask another tool yourself | A second bot reviews the work and sends faults back to be fixed |
| **Choosing a model** | You decide every time | You set the levels once, and each job goes to a model that fits |
| **Plan limits** | You move the work over yourself | Another provider can take over |

Review, choosing a model and switching at a limit are [opt-in](docs/guide.md#delegate-check-review-and-merge). The rest works right away.

## Teamwork and review

Give a job to a lead. It hands out the pieces, another bot reviews the work, and you get one answer:

```mermaid
flowchart LR
    lead["Lead<br/>splits the job"] --> work["Bots do the work<br/>each in its own role"]
    work --> review["<b>Review</b><br/>by another bot"]
    review -.->|"fault found"| work
    review --> answer(["One answer"])
    classDef accent stroke:#c2453b,stroke-width:2px
    class review accent
```

- **Every bot is its own specialist.** It has its own personality, instructions, skills and memory. Give the same model another role and it looks at the work differently: one wants to finish it, the other wants to break it.
- **A specialist travels light.** A bot carries its own skills, not the whole team's, and each one is a single line until the bot needs it.
- **Nobody signs off their own work.** An agent that reviews itself already knows its reasons, so it tends to defend them. Here another bot looks, from another maker first when you have one.
- **Faults go back to the bot that did the work,** in the same chat, where it still knows the details.
- **Risk sets the effort.** High-risk work always gets a review. A small, safe job does not have to wait for one.

### The same model, alone and in a team

Does a team really do better? We gave Sonnet 5.6 the same job twice: build a shared notebook app, then change it. Once in Claude Code alone, and once in a Hattera team of a lead, a builder and a checker. Every bot ran that same model, only the roles were different.

| | Claude Code alone | Hattera team |
| --- | --- | --- |
| Hidden checks passed | 64 of 64 | 64 of 64 |
| Two people add the same line | saved twice, without a warning | **right** |
| The same, on a page with repeated lines | wrong | **right** |
| `ROUND(1.1*3, 15)` gives 3.3 | wrong | **right** |
| **Harder cases** | **0 of 3** | **3 of 3** |

One run of each. The harder cases were found by the reviewer of another Hattera team on the same job. [Tokens, prices and method](docs/benchmarks.md) | [Turn it on](docs/guide.md#delegate-check-review-and-merge) | [When to use a team](docs/guide.md#when-to-use-a-team)

## Model routing

**Most tools ask which model you want. Hattera asks how hard the work is.**

The strongest model is more than a short summary needs, a small one is a risk where a mistake is expensive, and every plan has a limit. So Hattera puts the models of all your providers in one pipeline:

```mermaid
flowchart LR
    rate["<b>1. Rate</b><br/>how hard,<br/>how risky"] --> level["<b>2. Level</b><br/>your list<br/>of models"]
    level --> filter["<b>3. Filter</b><br/>who can<br/>run now"]
    filter --> pick["<b>4. Pick</b><br/>first in<br/>your order"]
    pick --> work["Work"] --> check["<b>5. Check</b><br/>tests or<br/>another bot"]
    check --> done(["Done"])
    check -.->|"failed twice: a level up"| level
    classDef accent stroke:#c2453b,stroke-width:2px
    class level,filter,pick accent
```

1. **Rate.** The lead says how hard the job is, from very easy to extra hard, and how risky.
2. **Level.** Each level is your own ordered list, with models from every provider side by side. High-risk work never goes to the easy levels, and easy levels are used only when something will check the result.
3. **Filter.** Models that are signed out, at a limit, or waiting for your yes to pay per use drop out. So a limit at one provider sends the job to the next.
4. **Pick.** The first model left in your order gets the job, and the reason is kept.
5. **Check.** Your tests or another bot judge the result. A review runs on the level of the work it checks, at least normal, and another maker's model goes first. A weaker model reviews only when nothing stronger can run, and the result says so. Work that fails twice moves up a level, and work of a kind that keeps failing starts higher next time.

**Steps 2 to 4 are fixed rules in code, with no AI in them.** The same rating, lists and account limits give the same model every time. The lead can ask for another model, but not above that level, and only with a reason.

**39 to 67% fewer tokens.** That is what our newest teams with routing used for that notebook app, compared with our earlier team without it. Each piece of work starts in a short chat of its own, so far less is read again. This counts tokens, not the bill. [Figures, prices and method](docs/benchmarks.md)

**Built for several providers, developed in the open.** Which mix of makers works best is an open question, and [your setup can help answer it](#contributing).

[How routing works, with the code](docs/architecture/routing.md) | [Set it up](docs/guide.md#how-hattera-picks-a-model)

## Token efficiency

Hattera sends less, and not only to Claude Code. This goes along with a simple question, before your own words:

| Provider | Before | Now | |
| --- | --- | --- | --- |
| Claude Code | 27,800 tokens | **11,600** | **58% less** |
| API providers, such as Mistral, Groq or OpenRouter | 15,800 | **7,100** | **55% less** |
| OpenCode | 27,600 | **16,200** | **41% less** |
| Codex | 25,200 | **15,500** | **39% less** |

"Before" is Hattera before this work. Claude Code on its own sends about 12,850, so in Hattera it starts lighter than without it.

A bot is shown only what its role needs, and the rest waits in a menu it can open. In a team, helpers look things up and bring back a short answer, and the lead reads one report.

<sub>Estimated from the size of the text, with a stand-in model. It counts tokens, not the bill. The API providers share one engine, which is the one measured. [Method](docs/benchmarks.md#3-the-size-of-what-is-sent) | [How it works](docs/guide.md#how-hattera-keeps-the-work-small)</sub>

## Features

- **20 engines.** Your own CLIs, subscriptions and API keys, side by side. Each bot has its own engine, model, instructions and folder.
- **Import of your existing setup.** Hattera finds the rules, skills and notes in your other AI tools and takes over what you select. You can undo it.
- **Delegation.** Give a job to a lead. It hands out the pieces to bots on different engines and brings back one answer.
- **Routines.** Start work on a schedule, from a webhook, or when something changes in GitHub or Todoist.
- **Undo for file changes.** In a project folder, Hattera takes a snapshot before each turn, so you can take back what that turn changed.
- **Runs on your computer.** Your bots, chats and notes stay with you, and there are no usage statistics.

[All features](docs/guide.md#what-you-can-do)

## Get started

**You need** [Node.js](https://nodejs.org/) 24 or later on macOS, Linux or Windows, and one AI provider: a CLI such as Claude Code or Codex that you are signed in to, or an API key. For work on code you also need Git.

**1. Install and start**

```sh
npm install -g hattera
hattera web
```

Your browser opens with Hattera in it. To try it without installing, run `npx hattera@latest web`.

**2. Connect a provider**

Hattera looks for the providers you are already signed in to and shows them as **Ready**. You give your first bot a name, and you can start to chat. To add more providers later, go to **Settings, Bots and models**.

**3. Get a second opinion**

With two providers, this is the quickest way to see the difference:

1. Create one bot on each, for example one on Claude Code and one on Codex.
2. Create a room with both, and set the default responder to **Everyone responds**.
3. Ask both the same thing: a plan you are unsure about, a text you wrote, or a decision you have to make. For code, set the room's **Working folder** to your repository and ask them to review your changes.
4. Compare the two. Where they disagree is where to look first.

New bots start on **Ask for approval**: file edits and commands wait for your yes.

**4. Turn on delegation with review**

This part is off until you want it, because it costs more.

1. Go to **Settings, Bots and models, Model routing** and switch on **Everyone**. Restart when Hattera asks.
2. Look at the levels from very easy to extra hard. Hattera drafts them from your models; move what you like.
3. For work on code, go further down on the same page, and under **Projects** add your repository and the command that runs its tests.
4. Ask a bot for something, and add: "Have one teammate do it and another one check it."

[How delegating, checking and merging work](docs/guide.md#delegate-check-review-and-merge)

<details>
<summary><b>Commands</b></summary>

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
<summary><b>Docker</b></summary>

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

### Data and privacy

- **Your data** is in `~/.hattera`. An older `~/.openmausbot` is used as it is. Folders for coding jobs are in `~/Hattera/worktrees`, and on Windows in `%LOCALAPPDATA%\Hattera\wt`.
- **API keys you enter** are in `config.json` in that folder, as plain text that only your user can read on macOS and Linux. Sign-ins of a CLI stay with that CLI.
- **What you send to a bot goes to that bot's provider,** as it does when you use the provider directly.
- **Hattera sends no usage statistics.**
- Hattera fetches a public list of models and prices from models.dev about twice a day.

<details>
<summary><b>Troubleshooting</b></summary>

- **`hattera: command not found`:** npm's folder for global programs is not in your PATH. `npx hattera@latest web` works without it.
- **It asks for a newer Node.js:** `node --version` has to say 24 or higher.
- **A provider says "Needs setup":** sign in with that provider's own CLI in a terminal, then press **Check again** in **Settings, Bots and models**. Or press **Set up** there.
- **The browser is not signed in:** run `hattera open` while no bot is working.
- **The port is taken:** `hattera web --port 8899`, or any other free port.
- **A bot waits and nothing happens:** look under **Needs you**. Questions and approvals are listed there.

More in the [setup guide](docs/cli-onboarding.md). For a server that is always on, see [self-hosting](docs/self-hosting.md).

</details>

## Research

[SMAT](https://delicatenorman.github.io/SMAT/) (Self-Managing Agent Teams, [paper](https://arxiv.org/abs/2612.34628), December 2026) is research on teams of agents that organize themselves. Hattera is not an implementation of it. We took three ideas:

| Idea in the paper | In Hattera |
| --- | --- |
| A team starts small and grows with the work | A bot starts with a few helpers and adds more from what their answers show |
| Shared notes are corrected, not piled up | A question asked again replaces the old answer, and Hattera marks what was built on it |
| The next step follows from the last one | The fix stays with the same bot until it fails again, and levels move with results |

**We left out its main idea, a team without a lead.** In Hattera somebody has to answer for the result, so there is a lead, and roles stay fixed.

The single record for each job follows another paper, [Handoff Debt](https://arxiv.org/abs/2606.02875): an agent that takes over work needs far fewer tokens when it is told what came before.

The results in those papers are theirs. We have not repeated them, and the figures above are only our own. **[Idea by idea, with the code for each](docs/architecture/helpers-and-smat.md)**

## Architecture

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

## Supported engines

Use one, or put several in the same team. Each bot can run on a different one.

| | Engines |
| --- | --- |
| **Command line agents,** with the sign-in or key they already have | Claude Code, Codex, Gemini CLI, Cursor, OpenCode, Grok CLI, Kimi CLI, Qwen, Droid, Cline, Hermes, Antigravity, pi |
| **API providers,** with your key | Grok API, Mistral, Groq, Cerebras, MiniMax, Amazon Bedrock, and any OpenAI-compatible or Anthropic-compatible API, such as OpenRouter |
| **Your own** | Any agent that speaks ACP, and local models, for example through Ollama |

[What each provider supports](docs/verification/provider-coverage.md)

**Know before you rely on it:** approvals are the provider's own, a check can be wrong, undo is best effort, and memory capture is selective. [Limits and fine print](docs/guide.md#limits-and-fine-print)

## Examples

- **Morning summary.** A routine reads what came in overnight and has the short version ready when you start.
- **Second opinion.** Two bots on different providers look at the same plan, text or decision, and you see where they disagree.
- **Documents and data.** Attach files, ask questions about them, and work with tables, SQL and charts.
- **Software factory.** A lead splits a feature, builders work in their own copies of the repository, your tests run, another bot reviews, and Hattera merges and tests again. You decide what reaches your main branch. The picture at the top is a run like this: built, a bug found, fixed and reviewed again in 3 minutes. [How it works](docs/architecture/team-work.md)

## Changelog

<!-- npm: version --><!-- The build writes the version here on npm. Write none by hand: the badge at the top follows npm. -->
What changed in each version, newest first: [changelog](CHANGELOG.md).

## Contributing

Hattera gets better with setups and ideas that are not ours. Good places to start:

- **Share your mix.** Which models do you put in which level, and where did routing choose badly? [Open an issue](https://github.com/Msalways/hattera/issues).
- **Test several providers.** The [token benchmark](evals/live/token-bench/README.md) has a setup with Claude, Codex and OpenCode in one team. It uses your own plans, and nobody has published results for it yet. Yours can be the first.
- **Add a provider.** A driver is [one file and a test](CONTRIBUTING.md#adding-a-provider-driver).

[Contribution guide](CONTRIBUTING.md) | [Security policy](SECURITY.md)

## Documentation

- **Start:** [setup in the terminal](docs/cli-onboarding.md), [self-hosting](docs/self-hosting.md), [on a VPS](docs/deploy-vps.md)
- **Use:** [memory](docs/memory.md), [approval levels](docs/approval-levels.md), [MCP servers](docs/custom-mcp-servers.md), [schedules](docs/routine-schedules.md)
- **Look inside:** [architecture](docs/architecture/README.md), [Hattera in depth](docs/guide.md)
- **Check us:** [benchmarks](docs/benchmarks.md), [providers](docs/verification/provider-coverage.md), [shared execution](docs/verification/shared-execution.md)

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
