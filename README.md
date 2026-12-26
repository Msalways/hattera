<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**A local-first app for personal AI agents.**

Give each bot a model, instructions and memory. Bring bots together in rooms, or let a coordinating bot delegate to teammates they can reach.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Try it](#try-it) | [Architecture](#architecture-at-a-glance) | [Team checks](#how-a-team-checks-work) | [Visual tour](#visual-tour)

</div>

## Try it

With Node.js 24 or later and npm, start Hattera and open the address it prints:

```sh
npm exec --yes --package=hattera@3.1.0 -- hattera web --cli-only
```

Connect a provider, then send your bot a task. The local runtime keeps running after the command exits.

<details>
<summary>Stop Hattera</summary>

```sh
npm exec --yes --package=hattera@3.1.0 -- hattera stop
```

</details>

### Try this first

1. Connect two model providers in **Model providers and accounts**.
2. Create two bots and select a different model for each.
3. Create a group with both bots and set its default responder to **Everyone responds**.
4. Ask the group: "Compare two ways to structure a personal budget spreadsheet and recommend one."
5. Read both replies. Continue with either bot, or ask a Chief of Staff to combine their perspectives.

## Why Hattera

- **Different perspectives:** use engines together and ask bots in a room to compare approaches.
- **Continuity:** give each bot its own instructions and inspectable Markdown memory.
- **A team that can delegate:** a Chief of Staff can ask teammates for help and return their results.
- **A rhythm for recurring work:** schedule a Routine and return to its result while Hattera is running.

A remote provider receives the data sent to it, and shared bot work runs on its owner's installation. [How shared execution works](docs/verification/shared-execution.md).

<p align="center"><img src="docs/screenshots/agent-profile-desktop.png" width="720" alt="Earlier Hattera conversation and bot profile"></p>

<p align="center"><sub>A bot conversation and its profile.</sub></p>

## Architecture at a glance

Hattera connects the desktop app and web interface to a local server. Model routing is opt-in.

### How it runs

```mermaid
flowchart TB
    person["Person"] --> desktop["Desktop app"] & web["hattera web"]
    desktop & web --> server["Local server"]
    server --> cli["CLI agents"] & acp["ACP agents"] & api["API providers"]
    server -.-> route["Routing"]
    route -.-> cli & acp & api
    classDef hub fill:#c2453b,stroke:#922e28,color:#ffffff
    class server hub
```

### What the server coordinates

```mermaid
flowchart TB
    server["Local server"] --> collab["Collaboration"] & memory["Memory"] & routines["Routines"] & tools["Tools"] & storage["Storage"]
    classDef hub fill:#c2453b,stroke:#922e28,color:#ffffff
    class server hub
```

**Collaboration** brings together rooms, Chief of Staff delegation and Tailscale-shared bots. **Memory** includes bot notes and project knowledge. **Tools** include MCP and skills, browser and computer, and Data. **Storage** holds messages, files and local data.

| Engine family | Registered engines |
| --- | --- |
| CLI agents and native bridge | Claude Code, Codex, pi, Antigravity |
| ACP agents | Grok CLI, Gemini CLI, Kimi CLI, Droid, Cursor, OpenCode, Qwen, Hermes, Cline, custom ACP |
| API providers | Grok API, OpenAI-compatible, MiniMax, Mistral, Cerebras, Groq |

Amazon Bedrock and Anthropic-compatible APIs are routes within the OpenAI-compatible driver. Explore [provider coverage](docs/verification/provider-coverage.md) and the [development guide](CONTRIBUTING.md).

### Follow a message through Hattera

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

## How a team checks work

A coordinating bot delegates to teammates they can reach. Project checks report their status, and risk-based review can request rework. Reviews can be pending, blocked or unreviewed.

<details>
<summary>Explore delegation, checks and review</summary>

Follow a delegated result through checks and review.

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
    review -->|pass, blocked, unreviewed| outcome
    outcome --> lead
    classDef hub fill:#c2453b,stroke:#922e28,color:#ffffff
    class lead hub
```

Explore [project checks and delegation](docs/verification/README.md).

</details>

## What it is good at

- **Research:** attach files and work with documents, SQL, tables and charts.
- **Compare:** bring bots with different models into a group and read their perspectives.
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
| **Rooms and Chief of Staff** | Gather bots or delegate to teammates they can reach and return their results. |
| **Providers** | Connect engines and API providers. |
| **Memory** | Keep inspectable Markdown notes and topic files. |
| **Tools and skills** | Connect MCP servers, enable skills and handle approval requests. |
| **Routines** | Schedule work once or repeatedly while the runtime is running. |
| **Data and files** | Attach files and work with documents, SQL, tables and charts. |
| **Browser and computer** | Use the built-in browser and selected computer surfaces. |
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
