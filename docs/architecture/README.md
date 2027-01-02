# How Hattera is built

Hattera is one Node.js server and a web page it serves. The server starts the engines you already have, such as Claude Code or Codex, and keeps what has to outlive one engine or one chat: memory, connections, schedules, and the record of who checked what.

These pages are for developers who want to check how it works. Each has a diagram, the steps in running order with the files that do them, and the known limits. A test ([`scripts/architecture-docs.test.ts`](../../scripts/architecture-docs.test.ts)) fails when a page names a file that is gone.

```mermaid
flowchart TB
    page["Web page<br/>src/"] -->|"HTTP"| server["<b>Server</b><br/>server/runtime.ts"]
    page <-->|"live events"| server
    clock["Routines<br/>clock, webhook, app"] --> server
    server --> ctx["<b>What this turn needs</b><br/>role, memory, tools"]
    ctx --> driver["Engine driver<br/>server/drivers/"]
    driver --> engine["Claude Code, Codex,<br/>ACP agents, API models"]
    engine -->|"app calls"| gate["App gateway<br/>server/connections/"]
    gate --> apps["Connected apps"]
    engine -->|"Hattera's own tools"| deleg["Routing and<br/>team work (opt-in)"]
    deleg --> server
    engine -->|"events"| server
    server --> disk[("Your data folder")]
    classDef accent stroke:#c2453b,stroke-width:2px
    class server,ctx accent
```

## The pages

| Page | The question it answers |
| --- | --- |
| [A turn](a-turn.md) | What happens between sending a message and the saved answer? |
| [Memory](memory.md) | What does a bot remember, when is it loaded, and how is it corrected? |
| [Routing](routing.md) | Who picks the model for a piece of work, and what happens at a limit? |
| [Team work](team-work.md) | How is work handed over, built, checked, fixed and merged? |
| [Helpers and SMAT](helpers-and-smat.md) | How do helpers share what they find, and which ideas come from research? |
| [Connected apps](connected-apps.md) | How does one connection serve every engine? |
| [Routines](routines.md) | What starts a routine, and what puts it on hold? |

## Where the code is

| Folder | What is in it |
| --- | --- |
| [`server/`](../../server) | The server. [`server/runtime.ts`](../../server/runtime.ts) holds the HTTP routes and ties the parts together |
| [`server/drivers/`](../../server/drivers) | One driver for each kind of engine, behind the contract in [`server/contracts.ts`](../../server/contracts.ts) |
| [`server/routing/`](../../server/routing) | Levels, model choice, checks and rework |
| [`server/connections/`](../../server/connections) | The gateway that passes app calls on |
| [`server/helpers/`](../../server/helpers) | Helpers and their shared notes |
| [`server/knowledge/`](../../server/knowledge) | Facts with their sources |
| [`shared/`](../../shared) | Types and rules that the server and the page both use |
| [`src/`](../../src) | The page, in React |

## How this goes with the figures

[What we measured](../benchmarks.md) says what Hattera costs and what it caught. These pages say how. Neither proves the other: a part can work as described and still not pay for itself on a small job. Where a part has not been measured on its own, its page says so.

For what you see as a user, read [Hattera in depth](../guide.md).
