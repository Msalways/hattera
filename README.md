<p align="center"><img src="public/hattera-mark.svg" width="72" alt="Hattera logo"></p>

# Hattera

**One workspace for your personal agents and the work you give them.**

Hattera is a local-first workspace for personal AI agents. Each bot has its own model, instructions, memory and permissions, and you can talk to it in a thread or bring bots together in a group. A Chief of Staff can coordinate permitted teammates and return their results to the conversation that asked.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

![Hattera workspace with a bot conversation and agent profile](docs/screenshots/agent-profile-desktop.png)

*A bot conversation and its profile, shown in a repository capture from an earlier build.*

[What is Hattera](#what-is-hattera) · [Get started](#get-started) · [Try this first](#try-this-first) · [Visual tour](#visual-tour) · [How it works](#how-it-works) · [Explore](#explore)

## What is Hattera?

Hattera brings conversations, agents and their tools into one workspace. It runs as a desktop app or as a local web workspace started from the CLI.

| Part of Hattera | What it does |
| --- | --- |
| **Bots and threads** | Give each bot a model, provider account, instructions, memory and permissions. Talk to it in its own threads. |
| **Groups and Chief of Staff** | Bring selected bots into a group, or have a Chief delegate to permitted teammates and return their results. |
| **Providers** | Configure supported engines and API providers, including Claude Code, Codex and OpenCode. Model and tool support differ by adapter. |
| **Memory** | Keep bot notes as inspectable, editable Markdown, with topic files for deeper context. |
| **Tools and skills** | Connect MCP servers, enable skills per bot and handle supported tool approval requests in the conversation. |
| **Routines** | Schedule a task once or repeatedly, with a separate result for each run. The runtime must be running. |
| **Data and files** | Attach files, preview supported text documents, and work with SQL, tables and charts in the Data workspace. |
| **Browser and computer** | Use the built-in browser and configured computer surfaces where available and permitted. |
| **Voice** | Configure spoken replies and voice notes for bots with the corresponding voice setup. |
| **Private collaboration** | Connect installations through Tailscale and explicitly share selected bots. Each owner's accounts and execution stay on their own machine. |

See [provider coverage](docs/verification/provider-coverage.md), [memory](docs/memory.md), [custom MCP servers](docs/custom-mcp-servers.md), [schedules](docs/routine-schedules.md), [approval levels](docs/approval-levels.md) and [shared execution](docs/verification/shared-execution.md).

## Get started

You need Node.js 24 or later and npm. Start the local web workspace:

```sh
npm exec --yes --package=hattera@2.0.0 -- hattera web --cli-only
```

Open the address printed in the terminal. The runtime stays running after the command exits. Connect a model provider in the app before asking a bot to work.

To stop the runtime:

```sh
npm exec --yes --package=hattera@2.0.0 -- hattera stop
```

## Try this first

1. Connect a model provider in **Model providers and accounts**.
2. Create a bot, choose its model, and set its instructions and permissions.
3. Open a thread and send a message, for example:

   > Help me plan my week. Ask me what I need to get done, then organize it into a short list of priorities.

4. Continue the conversation in the same thread. Review any tool requests that need your decision.
5. Explore **Tasks & routines** to schedule a recurring task, or create a group to talk with selected bots together.

## Visual tour

<details>
<summary>See the workspace, model picker and shared group</summary>

**Pick a model** — the model picker beside a bot conversation.

![Model picker in a bot conversation](docs/screenshots/docs-model-picker.png)

**Work across installations** — a recorded shared-group result on three isolated installations. The demo uses simulated Tailscale transport; select the image to watch it.

[![Shared group across three installations](docs/demos/three-cli-team.jpg)](docs/demos/three-cli-team.mp4)

These are repository captures from earlier builds; labels and layout can differ from the current interface.

</details>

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

| Part | What it does |
| --- | --- |
| Bot | Keeps an identity, instructions, memory, model and tool permissions. |
| Thread | Holds a conversation and its execution state. |
| Chief of Staff | Assigns work to permitted teammates and receives their results. |
| Group | Brings selected bots together in a shared conversation. |

## Explore

<details>
<summary>Memory, tools and scheduled work</summary>

- Bot memory is stored as inspectable Markdown, with topic files for deeper notes. See [memory](docs/memory.md).
- Connect supported MCP servers and choose which bots may use them. See [custom MCP servers](docs/custom-mcp-servers.md).
- Create routines for one-time or recurring work; the runtime must be running for scheduled work to execute. See [schedule syntax](docs/routine-schedules.md).
- Attach files and use the Data workspace for SQL, tables and charts. See the [Data engine](server/data/engine.ts).

</details>

<details>
<summary>Providers and approvals</summary>

Hattera connects to native agent engines and API providers. Installation, model options and permission behavior vary by adapter. See the [provider coverage](docs/verification/provider-coverage.md) and [approval levels](docs/approval-levels.md).

</details>

<details>
<summary>Architecture and development</summary>

The React interface communicates with a Node.js harness over HTTP and server-sent events. The harness manages provider processes, task coordination and persistence. See the [development guide](CONTRIBUTING.md) and [package scripts](package.json).

</details>

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
