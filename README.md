<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

<p><strong>Your own workspace for a team of AI agents.</strong></p>

<p>Run a local-first app that brings Claude Code, Codex, OpenCode and other supported providers together. Each bot has its own model, Markdown memory and permissions; a coordinating bot can delegate work and return the results to your conversation.</p>

<p>Use Hattera to research your files, get different models' perspectives, and schedule recurring tasks.</p>

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[How Hattera is different](#how-hattera-is-different) · [What it's good at](#what-its-good-at) · [What's inside](#whats-inside) · [Try this first](#try-this-first) · [How it works](#how-it-works) · [Visual tour](#visual-tour) · [Architecture and development](#architecture-and-development)

<img src="docs/screenshots/agent-profile-desktop.png" width="720" alt="Hattera workspace with a bot conversation and agent profile">

<sub>A bot conversation and its profile.</sub>

</div>

## What's new

### New in 3.1.0

Hattera 3.1.0 is available now on npm. Work a lead hands to teammates is now checked before it reaches you: every result says how it was checked, riskier tasks get a review, and with Approve for me the lead answers a teammate's routine command requests so that only risky ones reach you. Memory is filed by project, never keeps passwords, codes or card numbers, and you choose what each bot may read. Each project can have a test command you set and try, your standing rules reach every teammate word for word, and Hattera can merge a lead's finished pieces itself. On macOS, a project's test and setup commands can run in a sandbox, which is off by default.

[See everything that changed since 3.0.0](https://github.com/Msalways/hattera/compare/v3.0.0...v3.1.0).

[Explore the Hattera site](https://msalways.github.io/hattera/).

## Get started

With Node.js 24 or later and npm, start the local web workspace:

```sh
npm exec --yes --package=hattera@3.1.0 -- hattera web --cli-only
```

Open the printed address and connect a model provider in the app. The runtime stays running after the command exits.

<details>
<summary>Stop the local runtime</summary>

```sh
npm exec --yes --package=hattera@3.1.0 -- hattera stop
```

</details>

## How Hattera is different

| If you know… | Hattera brings together… |
| --- | --- |
| **Single-agent coding CLIs**, centered on a terminal session | Multiple persistent bots in one workspace, each with its own model, account, instructions, memory and permissions. Hattera works with existing engines such as Claude Code, Codex and OpenCode. |
| **Agent frameworks and SDKs** | A desktop or local web app with conversations, groups, tools, memory and a Chief of Staff that can delegate to permitted teammates and return their results. |
| **Hosted assistant chat apps**, organized around an assistant or provider | Bots configured with different supported providers and models, their own Markdown memory and group conversations in a local-first workspace. |
| **Workflow and automation tools**, organized around scheduled workflows | Conversational bots with their own context and permissions, plus routines for scheduled work and results in Hattera. |

The local runtime stores its workspace on your machine and runs its locally configured processes there. A cloud model provider still receives the data sent to it; a shared bot's work runs on its owner's installation. [Shared execution](docs/verification/shared-execution.md)

## What it's good at

- **A small team across providers:** give specialists different models and bring them together in a group or through a Chief of Staff.
- **A personal assistant that keeps context:** bot-specific Markdown memory carries notes between conversations.
- **Recurring work:** schedule a routine and return to the result of each run.
- **Different perspectives on a task:** ask bots configured with different supported models in a shared group.
- **Research with your materials:** attach files, preview supported text documents and use the Data workspace for SQL, tables and charts.
- **Working with a colleague:** share a selected bot across installations over Tailscale; its account credentials stay with its owner.

## What's inside

Hattera brings conversations, agents and their tools into one workspace. It runs as a desktop app or as a local web workspace started from the CLI.

| Part of Hattera | What it does |
| --- | --- |
| **Bots and threads** | Give each bot a model, provider account, instructions, memory and permissions. Talk to it in its own threads. |
| **Groups and Chief of Staff** | Bring selected bots into a group, or have a Chief delegate to permitted teammates and return their results. |
| **Providers** | Configure supported engines and API providers, including Claude Code, Codex and OpenCode. |
| **Memory** | Keep bot notes as inspectable, editable Markdown, with topic files for deeper context. |
| **Tools and skills** | Connect MCP servers, enable skills per bot and handle supported tool approval requests in the conversation. |
| **Routines** | Schedule a task once or repeatedly, with a separate result for each run. The runtime must be running. |
| **Data and files** | Attach files, preview supported text documents, and work with SQL, tables and charts in the Data workspace. |
| **Browser and computer** | Use the built-in browser and configured computer surfaces. |
| **Voice** | Configure spoken replies and voice notes for bots. |
| **Private collaboration** | Connect installations through Tailscale and explicitly share selected bots. Each owner's accounts and execution stay on their own machine. |

Docs: [providers](docs/verification/provider-coverage.md) · [memory](docs/memory.md) · [MCP servers](docs/custom-mcp-servers.md) · [schedules](docs/routine-schedules.md) · [approvals](docs/approval-levels.md) · [shared execution](docs/verification/shared-execution.md).

## Try this first

1. Connect two model providers in **Model providers and accounts**.
2. Create two bots and select a different configured model for each.
3. Create a group with both bots and set its default responder to **Everyone responds**.
4. Send the group a question, for example:

   > Compare two ways to structure a personal budget spreadsheet and recommend one.

5. Read both replies in the group. Continue with either bot, or add a Chief of Staff to the group and ask it to combine their perspectives.

## How it works

Talk to a bot in a thread or gather bots in a group. A Chief can delegate work to permitted teammates; bots use their own memory and configured tools.

```mermaid
flowchart LR
    Person[You] --> Thread[Conversation thread]
    Person --> Group[Group chat]
    Thread --> Bot[Bot]
    Thread --> Chief[Chief of Staff]
    Group --> Bot
    Group --> Chief
    Chief -->|delegates to| Teammates[Permitted teammates]
    Teammates -->|results| Chief
    Bot --> Memory[Its memory files]
    Bot --> Tools[Its tools and skills]
    Teammates --> TeamMemory[Their memory files]
    Teammates --> TeamTools[Their tools and skills]
```

## Visual tour

<details>
<summary>See the model picker and shared group</summary>

**Pick a model** — the model picker beside a bot conversation.

<p align="center"><img src="docs/screenshots/docs-model-picker.png" width="720" alt="Model picker in a bot conversation"></p>

**Work across installations** — a recorded shared-group result on three isolated installations. The demo uses simulated Tailscale transport; select the image to watch it.

<p align="center"><a href="docs/demos/three-cli-team.mp4"><img src="docs/demos/three-cli-team.jpg" width="720" alt="Shared group across three installations"></a></p>

These are repository captures from earlier builds; labels and layout can differ from the current interface.

</details>

## Architecture and development

<details>
<summary>How the app is built</summary>

The React interface communicates with a Node.js harness over HTTP and server-sent events. The harness manages provider processes, task coordination and persistence. Model options and permission behavior vary by adapter. See the [development guide](CONTRIBUTING.md) and [package scripts](package.json).

</details>

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
