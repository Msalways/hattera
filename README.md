<p align="center"><img src="public/hattera-mark.svg" width="72" alt="Hattera logo"></p>

# Hattera

**One workspace for your personal agents and the work you give them.**

Hattera runs a local-first workspace where bots have their own models, instructions, memory and permissions. Talk to one directly, or ask a Chief of Staff to coordinate work and bring the results back to you.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[![Hattera coding-team tutorial: a Chief receives a sample coding task](docs/demos/hattera-tutorial/hattera-demo-poster.jpg)](docs/demos/hattera-tutorial/README.md)

*A real coding-team tutorial using Docker installations and simulated network transport. Select the image for the recording and its scope.*

[Why Hattera](#why-hattera) · [Get started](#get-started) · [Try this first](#try-this-first) · [Visual tour](#visual-tour) · [How it works](#how-it-works) · [Explore](#explore)

## Why Hattera

- **Pick the right model for each job.** Give bots their own provider, model and account: Claude, Codex, OpenCode and others can work on the same team. [Bot configuration](shared/wire.ts) · [Provider coverage](docs/verification/provider-coverage.md)
- **Ask once, get the work back.** A Chief of Staff delegates to permitted teammates and brings their results back to the conversation that asked. [Chief of Staff](server/chief-of-staff.ts)
- **Keep memory in files you can read.** Each bot's notes live in Markdown, where you can inspect and edit them. [Memory store](server/memory-store.ts)
- **Choose what each bot can do.** Set its permissions and respond to approval requests in the conversation. [Tool policy](server/agent-tool-policy.ts) · [Approval levels](docs/approval-levels.md)
- **Put repeat work on a schedule.** Routines start tasks once or on a recurring schedule and keep a result for each run. [Routines](server/routines.ts)
- **Work with a colleague across installations.** Connect through Tailscale and explicitly share selected bots; each owner's accounts and task execution stay on their own machine. [Collaboration service](server/collaboration-service.ts) · [Shared execution](docs/verification/shared-execution.md)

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
2. Create a bot, select its model, and set its workspace and permissions.
3. Point its workspace at a repository you want to understand. Open a thread and send:

   > Read this repository and explain what it does, where the main entry points are, and how to run its tests. Cite the files you used. Don't change anything.

4. Watch the bot inspect files and return a map of the project with file references. If it asks to use a tool, review the request in the thread.
5. When you need a second opinion, set up a Chief of Staff and permitted teammates. Ask the Chief to have one bot investigate while another reviews the findings.

For a worked example, [watch the coding-team tutorial](docs/demos/hattera-tutorial/README.md). It shows a sample bug fix and a separate review, with the recording's limitations documented alongside it.

## Visual tour

<details>
<summary>See the workspace, model picker and shared group</summary>

**A bot of your own** — a conversation alongside its editable agent profile.

![Bot conversation and agent profile](docs/screenshots/agent-profile-desktop.png)

**Pick a model** — the model picker beside a bot conversation.

![Model picker in a bot conversation](docs/screenshots/docs-model-picker.png)

**Work across installations** — a recorded shared-group result on three isolated installations. The demo uses simulated Tailscale transport; select the image to watch it.

[![Shared group across three installations](docs/demos/three-cli-team.jpg)](docs/demos/three-cli-team.mp4)

These are repository captures from earlier builds; labels and layout can differ from the current interface.

</details>

## How it works

You talk to one bot; it can send work to several teammates in parallel and bring their results back in one answer.

```mermaid
flowchart LR
    You -->|task| Chief[Chief of Staff]
    Chief -->|assignment| Builder[Builder bot]
    Chief -->|assignment| Reviewer[Reviewer bot]
    Builder -->|result| Chief
    Reviewer -->|result| Chief
    Chief -->|combined response| You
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
