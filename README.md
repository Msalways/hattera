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
``

</details>

## Why Hattera

- **Different perspectives:** use supported engines together and ask bots in a room to compare approaches.
- **Continuity:** give each bot its own instructions and inspectable Markdown memory.
- **A team that can delegate:** a Chief of Staff can ask permitted teammates for help and return their results.
- **A rhythm for recurring work:** schedule a Routine and return to its result while Hattera is running.

Hattera runs locally, but a selected remote provider receives the data sent to it. Shared bot work runs on its owner's installation. [How shared execution works](docs/verification/shared-execution.md).

<p align="center"><img src="docs/screenshots/agent-profile-desktop.png" width="720" alt="Earlier Hattera conversation and bot profile"></p>

<p align="center"><sub>Earlier build; the current interface may differ.</sub></p>

## Architecture at a glance

The interface talks to a local server that manages conversations, agents and tools. The map shows relationships, not a claim that every turn uses every subsystem.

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

Model routing is opt-in. Adapters and providers have different model, tool and approval capabilities; a remote request leaves the local machine. See the [provider coverage](docs/verification/provider-coverage.md) and [development guide](CONTRIBUTING.md).

<details>
<summary>Follow a message through Hattera</summary>

A simplified turn: the server selects an adapter, exchanges events with it, and handles tools or approvals when the chosen route asks for them. Context and approval behavior vary by adapter.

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

The sequence omits failures, interruptions and adapter-specific steps. See [provider coverage](docs/verification/provider-coverage.md) and [approval levels](docs/approval-levels.md).

</details>

## How a team checks work

A coordinating bot can delegate to permitted teammates. For delegated project work, configured checks and risk-based review can apply; a result can report that checks did not run or that review is blocked.

<details>
<summary>Explore delegation, checks and review</summary>

This flow describes possible paths rather than a promise that every task runs tests or receives a review.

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

Review can be pending, blocked or unreviewed; a different model is not always available. [Project checks and delegation](docs/verification/README.md) describe the available verification routes.

</details>

## What it is good at

- **Research:** attach files and work with supported documents, SQL, tables and charts.
- **Compare:** bring bots with different supported models into a group and read their perspectives.
- **Remember:** keep bot-specific notes in editable Markdown.
- **Repeat:** schedule a Routine and return to its result.

## What's new in 3.1.0

Delegated project results report their check status. Risk-based review can request rework. Project-scoped memory and configured test commands help keep context and checking tied to a project.

[See changes since 3.0.0](https://github.com/Msalways/hattera/compare/v3.0.0...v3.1.0) | [Explore the Hattera site](https://msalways.github.io/hattera/)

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
