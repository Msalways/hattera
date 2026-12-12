<p align="center"><img src="public/hattera-mark.svg" width="72" alt="Hattera logo"></p>

# Hattera

**One workspace for your personal agents and the work you give them.**

Hattera runs a local-first workspace where bots have their own models, instructions, memory and permissions. Talk to one directly, or ask a Chief of Staff to coordinate work and bring the results back to you.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license) [![CI](https://github.com/Msalways/hattera/actions/workflows/ci.yml/badge.svg)](https://github.com/Msalways/hattera/actions/workflows/ci.yml)

[![Hattera coding-team tutorial: a Chief receives a sample coding task](docs/demos/hattera-tutorial/hattera-demo-poster.jpg)](docs/demos/hattera-tutorial/README.md)

*A real coding-team tutorial using Docker installations and simulated network transport. Select the image for the recording and its scope.*

[Get started](#get-started) · [Try this first](#try-this-first) · [How it works](#how-it-works) · [Explore](#explore) · [License](#license)

## Get started

You need Node.js 24 or later and npm. Start the local web workspace:

```sh
npm exec --yes --package=hattera@2.0.0 -- hattera web --cli-only
```

Open the address printed in the terminal. The runtime stays running after the command exits. Configure a supported model provider in the app before asking a bot to work; provider setup and availability depend on the provider.

To stop the runtime:

```sh
npm exec --yes --package=hattera@2.0.0 -- hattera stop
```

## Try this first

1. Connect a model provider in **Model providers and accounts**.
2. Create a bot, select its model, and set its workspace and permissions.
3. Open a thread and ask it to inspect a small project or summarize a file. Review any tool requests the provider presents.
4. When you need more than one specialist, set up a Chief of Staff and permitted teammates. Ask the Chief to delegate a bounded task and return their results.

For a worked example, [watch the coding-team tutorial](docs/demos/hattera-tutorial/README.md). It shows a sample bug fix and a separate review, with the recording's limitations documented alongside it.

## How it works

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

Delegation and approvals depend on the selected provider and configured permissions.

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
