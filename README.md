<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**A local-first app for personal AI agents.**

Give each bot a model, instructions and memory. Bring bots together in rooms, or let a coordinating bot delegate to permitted teammates.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Try it](#try-it) | [Architecture](#architecture-at-a-glance) | [Team checks](#how-a-team-checks-work) | [Visual tour](#visual-tour)

</div>

## Try it

With Node.js 24 or later and npm, start Hattera and open the address it prints:

```sh
npm exec --yes --package=hattera@3.1.0 -- hattera web --cli-only
```

Connect a supported provider, then send your bot a task. The local runtime keeps running after the command exits.

<details>
<summary>Stop Hattera</summary>

```sh
npm exec --yes --package=hattera@3.1.0 -- hattera stop
```

</details>

### Try this first

1. Connect two model providers in **Model providers and accounts**.
2. Create two bots and select a different configured model for each.
3. Create a group with both bots and set its default responder to **Everyone responds**.
4. Ask the group: "Compare two ways to structure a personal budget spreadsheet and recommend one."
5. Read both replies. Continue with either bot, or ask a Chief of Staff to combine their perspectives.

## Why Hattera

- **Different perspectives:** use supported engines together and ask bots in a room to compare approaches.
- **Continuity:** give each bot its own instructions and inspectable Markdown memory.
- **A team that can delegate:** a Chief of Staff can ask permitted teammates for help and return their results.
- **A rhythm for recurring work:** schedule a Routine and return to its result while Hattera is running.

Hattera runs locally, but a selected remote provider receives the data sent to it. Shared bot work runs on its owner's installation. [How shared execution works](docs/verification/shared-execution.md).

<p align="center"><img src="docs/screenshots/agent-profile-desktop.png" width="720" alt="Earlier Hattera conversation and bot profile"></p>

<p align="center"><sub>A bot conversation and its profile.</sub></p>

## Architecture at a glance

The interface talks to a local server that manages conversations, agents and tools.

```mermaid
flowchart LR
    person["Person"]
    subgraph interfaces["Interfaces"]
        desktop["Electron desktop"]
        web["hattera web CLI"]
    end
    subgraph local["Local server"]
        server["HTTP, events and coordination"]
        routing["Model routing when enabled"]
    end
    subgraph engines["Engines and providers"]
        native["Claude Code, Codex, pi"]
        acp["OpenCode, Gemini CLI, Cline, Qwen, custom ACP"]
        api["OpenAI-compatible, Anthropic-compatible, Bedrock, Groq, Cerebras, Mistral, MiniMax, Grok"]
    end
    subgraph collaboration["Collaboration"]
        rooms["Rooms"]
        chief["Chief of Staff delegation"]
        shared["Tailscale shared bots"]
    end
    subgraph knowledge["Memory and knowledge"]
        memory["Bot memory and project knowledge"]
    end
    subgraph automation["Routines"]
        routines["Scheduled work"]
    end
    subgraph tools["Tools"]
        mcp["MCP and skills"]
        computer["Browser and computer"]
        data["Data"]
    end
    subgraph storage["Storage"]
        files["Messages, files and local data"]
    end
    person --> desktop & web
    desktop & web -->|HTTP and events| server
    server -->|when enabled| routing
    server -->|selected adapter| native & acp & api
    routing -->|selection| native & acp & api
    server --> rooms & chief & shared
    server --> memory & routines
    server --> mcp & computer & data
    server --> files
```

Model routing is opt-in. Explore [provider coverage](docs/verification/provider-coverage.md) and the [development guide](CONTRIBUTING.md).

<details>
<summary>Follow a message through Hattera</summary>

The server selects an adapter, exchanges events with it, and handles requested tools and approvals.

```mermaid
sequenceDiagram
    actor Person
    participant UI as Desktop or web UI
    participant Server as Local server
    participant Adapter as Engine adapter
    participant Provider as Engine or provider
    participant Tools as Tools and approval
    Person->>UI: Send a message
    UI->>Server: Submit to a conversation
    Server->>Adapter: Start turn with selected model
    Adapter->>Provider: Send request
    opt Tool or approval requested
        Provider-->>Adapter: Request action
        Adapter->>Tools: Request tool or decision
        Tools-->>Adapter: Result or decision
        Adapter->>Provider: Continue turn
    end
    Provider-->>Adapter: Events and result
    Adapter-->>Server: Turn events
    Server-->>UI: Conversation updates
    UI-->>Person: Show result
```

Explore [provider coverage](docs/verification/provider-coverage.md) and [approval levels](docs/approval-levels.md).

</details>

## How a team checks work

A coordinating bot delegates to permitted teammates. Configured checks report their status, and risk-based review can request rework. Reviews can be pending, blocked or unreviewed.

<details>
<summary>Explore delegation, checks and review</summary>

Follow a delegated result through checks and review.

```mermaid
flowchart LR
    lead["Coordinating bot"] --> handoff["Permitted teammate"]
    handoff --> work["Work result"]
    work -->|when applicable| checks["Project check status"]
    work -->|no applicable check| policy["Risk and review policy"]
    checks --> policy
    policy -->|review due| review["Review"]
    policy -->|review not due| outcome["Reported outcome"]
    review -->|blocking findings| rework["Rework"]
    rework -->|within round limit| review
    review -->|pass, blocked or unreviewed| outcome
    outcome --> lead
```

Explore [project checks and delegation](docs/verification/README.md).

</details>

## What it is good at

- **Research:** attach files and work with supported documents, SQL, tables and charts.
- **Compare:** bring bots with different supported models into a group and read their perspectives.
- **Remember:** keep bot-specific notes in editable Markdown.
- **Repeat:** schedule a Routine and return to its result.

## What's new in 3.1.0

- **Check status:** delegated writing results show whether checks passed, failed, were not run or remain unchecked. [#178](https://github.com/Msalways/hattera/pull/178)
- **Risk-based review:** review delegated work and send blocking findings back for rework. [#167](https://github.com/Msalways/hattera/pull/167)
- **Project memory:** the lead's memory follows the project it worked in. [#170](https://github.com/Msalways/hattera/pull/170)
- **Project test commands:** set and try commands from the project page, including checks for changed files. [#179](https://github.com/Msalways/hattera/pull/179)
- **Clearer command activity:** see command steps in the turn and keep long tool names readable. [#152](https://github.com/Msalways/hattera/pull/152), [#153](https://github.com/Msalways/hattera/pull/153)

[See changes since 3.0.0](https://github.com/Msalways/hattera/compare/v3.0.0...v3.1.0)

## What's inside

| Part | What it does |
| --- | --- |
| **Bots and threads** | Give each bot a model, provider account, instructions, memory and permissions. |
| **Rooms and Chief of Staff** | Gather bots or delegate to permitted teammates and return their results. |
| **Providers** | Configure supported engines and API providers. |
| **Memory** | Keep inspectable Markdown notes and topic files. |
| **Tools and skills** | Connect MCP servers, enable skills and handle supported approval requests. |
| **Routines** | Schedule work once or repeatedly while the runtime is running. |
| **Data and files** | Attach files and work with supported documents, SQL, tables and charts. |
| **Browser and computer** | Use the built-in browser and configured computer surfaces. |
| **Voice** | Configure spoken replies and voice notes. |
| **Private collaboration** | Share selected bots across installations using Tailscale. |

Docs: [providers](docs/verification/provider-coverage.md) | [memory](docs/memory.md) | [MCP servers](docs/custom-mcp-servers.md) | [schedules](docs/routine-schedules.md) | [approvals](docs/approval-levels.md) | [shared execution](docs/verification/shared-execution.md).

## Visual tour

<details>
<summary>Watch an earlier shared-group demonstration</summary>

[![Shared group across three installations](docs/demos/three-cli-team.jpg)](docs/demos/three-cli-team.mp4)

Earlier isolated demonstration; Tailscale transport was simulated. The image links to the recording.

</details>

## Development

Read the [development guide](CONTRIBUTING.md) and [package scripts](package.json).

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
