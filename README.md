<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

<h3>One home for all your AI agents</h3>

**Run the coding agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team that gives each job to a model that fits, reviews each other's work, and keeps its memory when you switch.**

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![Node.js 24 or later](https://img.shields.io/badge/node-24%2B-3c873a)](#get-started) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Get started](#get-started) | [Model routing](#model-routing) | [Independent review](#independent-review) | [Architecture](#architecture) | [Documentation](#documentation)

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

## Model routing

**Most tools ask which model you want. Hattera asks how hard the work is.**

The strongest model is more than a rename needs, a small one is a risk where a mistake is expensive, and every plan has a limit. So Hattera puts the models of all your providers in one pipeline:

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

### Results

The same app, built from a spec and then changed. All of them passed the same 64 hidden checks:

| | All tokens | Reviewed by another bot |
| --- | --- | --- |
| Claude Code alone | 0.87 million | no |
| Hattera team without routing | 10.75 million | yes |
| **Hattera team with routing** | **3.51 and 6.55 million, 67% and 39% fewer** | yes, always by the strongest model |

With routing, each piece of work starts in a short chat of its own, so far less is read again. The price went up, because the strongest model did the hard work and every review: $8.61 and $11.49, against $5.67 without routing and $1.00 for Claude Code alone. So a single bot is the right choice for most small jobs, and a team is for work where a missed fault costs more. These are one or two runs of each, and the run without routing is of an older version. [All figures](docs/benchmarks.md)

**We want to develop this in the open.** Routing is built for several providers, but these runs used only Claude models. Which mix of makers works best is an open question, and [your setup can help answer it](#contributing).

[How routing works, with the code](docs/architecture/routing.md) | [Set it up](docs/guide.md#how-hattera-picks-a-model)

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

**3. Compare two reviews**

With two providers, this is the quickest way to see the difference:

1. Create one bot on each, for example one on Claude Code and one on Codex.
2. Create a room with both. Set its **Working folder** to a repository, and the default responder to **Everyone responds**.
3. Make a small change in that repository and ask: "Review my uncommitted changes. List bugs and risks, most serious first."
4. Compare the two. Where they disagree is where to look first.

New bots start on **Ask for approval**: file edits and commands wait for your yes.

**4. Turn on delegation with review**

This part is off until you want it, because it costs more.

1. Go to **Settings, Bots and models, Model routing** and switch on **Everyone**. Restart when Hattera asks.
2. Look at the levels from very easy to extra hard. Hattera drafts them from your models; move what you like.
3. Further down on the same page, under **Projects**, add your repository and the command that runs its tests.
4. Ask a bot for something, and add: "Have one teammate build it and another one check it."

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

## Independent review

In an earlier run of that app, a change was finished and all 63 of the team's own tests passed. It still had two bugs: a line added by two people could be saved twice, and `ROUND(1.1*3, 15)` did not give 3.3. A second agent found both. After the fix, the next review found that the first one could still happen on a page with repeated lines.

```mermaid
flowchart LR
    b1["Build<br/>63 tests pass"] --> c1["<b>Review</b><br/>two bugs"]
    c1 --> b2["Fix"]
    b2 --> c2["<b>Review</b><br/>one remains"]
    c2 --> b3["Fix"]
    b3 --> c3(["Review passed"])
    classDef accent stroke:#c2453b,stroke-width:2px
    class c1,c2 accent
```

Claude Code alone got the same job and passed every hidden check too. **Its app contained both bugs.**

An agent that reviews its own work already knows its reasons, so it tends to defend them. In Hattera, the reviewer is never the bot that did the work.

**What that run taught us:** its last reviews ran on the smallest model. A harder test later found 45 wrong merges in the finished app, out of 124,096. Now a review runs on the level of the work it checks. In the two runs since then, and in the app of Claude Code alone, none were wrong.

**Use it where a mistake is expensive.** It is off by default, and you choose it for each job. Every review is more work for a model, so a team costs several times as much as a single bot: four to five times on our small jobs, and more on the larger app. This example is one run of each. [Results, costs and limits](docs/benchmarks.md) | [When to use a team](docs/guide.md#when-to-use-a-team)

## Token efficiency

| Sent along with a simple question | Tokens, estimated |
| --- | --- |
| Claude Code on its own | 12,850 |
| **Claude Code in Hattera** | **11,600** |

So everyday use with one bot starts about as light as the tool itself. A bot is shown only what its role needs, and the rest waits in a menu it can open. This counts size, not the bill. [Other engines, and how it works](docs/guide.md#how-hattera-keeps-the-work-small)

In a team, the bot that did the work fixes it in the same chat, helpers look things up and bring back a short answer, and the lead reads one report.

### Research behind it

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

## Changelog

<!-- npm: version --><!-- The build writes the version here on npm. Write none by hand: the badge at the top follows npm. -->
What changed in each version, newest first: [changelog](CHANGELOG.md).

## Contributing

Hattera gets better with setups and ideas that are not ours. Good places to start:

- **Share your mix.** Which models do you put in which level, and where did routing choose badly? [Open an issue](https://github.com/Msalways/hattera/issues).
- **Test several providers.** The [token benchmark](evals/live/token-bench/README.md) has a setup with Claude, Codex and OpenCode in one team. It uses your own plans. We have not published results for it yet, good or bad ones are welcome.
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
