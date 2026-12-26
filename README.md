<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**A local-first app for personal AI agents.**

Give each bot a model, instructions and memory. Bring bots together in rooms, or let a coordinating bot delegate to teammates they can reach.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Try it](#try-it) | [Memory](#how-hattera-remembers) | [Team checks](#how-a-team-checks-work) | [Visual tour](#visual-tour)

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

## How Hattera remembers

Each bot keeps its memory as Markdown files in its own folder. Hattera loads the core before every reply, notices durable facts after a chat goes quiet, tidies them nightly, and records the changes it sees in a journal you can undo from.

```mermaid
flowchart TB
    files[("<b>Markdown files</b><br/>in the bot's own folder")]
    subgraph before["<b>Before every reply</b>"]
        core["<b>MEMORY.md</b><br/>first 200 lines<br/>or 24,000 bytes"]
        context["Topic index<br/>About me<br/>Team memory<br/>Last 2 days of work"]
        recall["<b>Recall</b><br/>Up to 4 notes<br/>+ 4 past passages"]
        core ~~~ context ~~~ recall
    end
    reply(["<b>The reply</b>"])
    subgraph after["<b>After the chat goes quiet</b><br/>2 minutes or 6 turns"]
        capture["<b>Capture</b> facts"]
        organize["<b>Organize</b> into<br/>topic files"]
        tidy["<b>Nightly tidy</b><br/>Expire<br/>De-duplicate<br/>Supersede, dated"]
        capture --> organize ~~~ tidy
    end
    journal["<b>Journal</b><br/>Every change<br/>One-click undo"]
    files --> core
    recall --> reply --> capture
    organize --> files
    tidy --> files
    files -.-> journal
    classDef accent stroke:#c2453b,stroke-width:2px
    class files,journal accent
```

### How it compares

| | Hattera | Claude Code | Codex CLI | Gemini CLI | Cursor | ChatGPT / Claude apps |
| --- | --- | --- | --- | --- | --- | --- |
| **Where memory lives** | Markdown files in the bot's own folder | `CLAUDE.md` / `AGENTS.md`; auto memory in `~/.claude/projects/<project>/memory/` [1] | `AGENTS.md`; generated memories in `$CODEX_HOME/memories/` (v1) [2], [3] | `GEMINI.md` (global, repo) and private per-project memory [4], [5] | Rules; Memories stored per project, managed in Settings [6], [7] | Saved memories in your account; Claude keeps them as topics, per project [8], [9] |
| **Learns on its own** | From eligible 1:1 chats; can be switched off | Auto memory, on by default in local sessions [1] | Memory generation, controlled by settings [3] | Auto Memory (experimental, off by default) drafts patches; none applied without approval [5] | Background-generated Memories need your approval (2025 changelog) [6] | ChatGPT can save details itself; Claude saves topics as you chat [8], [9] |
| **Uses past conversations before replying** | 1:1 chats: up to 4 notes and 4 past passages; every prompt carries a 2-day brief of other chats | Not documented | Injects generated memories into later sessions [3] | Auto Memory mines past sessions into proposals [5] | Memories drawn from conversations [6] | ChatGPT: optional "Reference chat history". Claude: finds relevant topics; searches past chats when asked, on paid plans [8], [9] |
| **Cleans itself up** | Expires dated notes, merges exact duplicates, strikes out contradicted ones with a date | Claude is reminded to merge or drop stale entries near the 200-line / 25 KB limit [1] | Consolidation; memories unused for 30 days (default) stop being eligible [3] | Not documented | Not documented | Claude (Pro, Max, Ultra): background linking, duplicate merging, history of outdated lines [9]. ChatGPT: automatic prioritization on some plans [8] |
| **Change history and undo** | Journal with diffs; one-click undo where the earlier text is kept | Editable files; history and undo not documented [1] | Not documented | Review diffs in `/memory inbox` before applying; undo not documented [5] | Manage in Settings; undo not documented [6] | ChatGPT: version history, depending on plan and platform [8]. Claude: view, edit and export; reset cannot be undone [9], [10] |
| **Same memory when the model or engine changes** | Notes belong to the bot, not the engine | Not documented | Not documented | Not documented | Not documented | Not documented |
| **Shared with a team** | Bots propose shared facts; an admin reviews them | Commit project instructions; auto memory not documented as shared [1] | Commit `AGENTS.md` [2] | Commit the repo `GEMINI.md` [4] | Team rules managed by admins [7] | ChatGPT: admins manage memory settings [8]. Claude: owners switch memory on or off for the organization [9] |

OpenCode loads `AGENTS.md` instructions, falling back to `CLAUDE.md`, together with the selected provider's prompt [11]; its documentation describes no automatic learned memory.

<sub>Sources: [1] [Claude Code memory](https://code.claude.com/docs/en/memory) · [2] [Codex prompting guide](https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide) · [3] [Codex configuration reference](https://developers.openai.com/codex/config-reference/) · [4] [Gemini CLI memory files](https://geminicli.com/docs/tools/memory/) · [5] [Gemini CLI Auto Memory](https://geminicli.com/docs/cli/auto-memory/) · [6] [Cursor changelog: Memories](https://cursor.com/changelog/page/16) · [7] [Cursor 2.0 changelog](https://cursor.com/changelog/2-0) · [8] [ChatGPT memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) · [9] [Claude chat search and memory](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) · [10] [Claude memory import and export](https://support.claude.com/en/articles/12123587-import-and-export-your-memory-from-claude) · [11] [OpenCode instructions](https://opencode.ai/docs/instructions/)</sub>

<sub>Compared from each product's documentation on 26 December 2026; this compares documented features, not measured recall. "Not documented" means the cited pages do not say, not that the feature is absent. The Gemini CLI pages carry a notice that Antigravity CLI replaced it on 18 June 2026. Hattera's column is described in [the memory guide](docs/memory.md).</sub>

[1]: https://code.claude.com/docs/en/memory
[2]: https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide
[3]: https://developers.openai.com/codex/config-reference/
[4]: https://geminicli.com/docs/tools/memory/
[5]: https://geminicli.com/docs/cli/auto-memory/
[6]: https://cursor.com/changelog/page/16
[7]: https://cursor.com/changelog/2-0
[8]: https://help.openai.com/en/articles/8590148-memory-in-chatgpt
[9]: https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context
[10]: https://support.claude.com/en/articles/12123587-import-and-export-your-memory-from-claude
[11]: https://opencode.ai/docs/instructions/

### Why it matters

Switch a bot from Claude Code to Codex and its notes come with it, because they belong to the bot rather than to the engine. Open the folder in any editor or Obsidian to read or change what the bot knows; your edits are journaled too. A wrong note is one click from undone.

<details>
<summary>Limits and fine print</summary>

- **Capture is selective.** It reads one-to-one chats only. Rooms, failed turns and turns started by other bots or by Hattera itself are skipped, and a forced quit can lose a capture that was still pending. Recall in rooms and automated turns brings notes only, not past conversations. Hattera does not promise that a given fact is captured.
- **Some journal entries cannot be undone:** those whose earlier text held a credential, and those whose earlier text was too large to keep. The journal records changes the app can see; a row that cannot be written is logged and dropped.
- **The size limit applies to what loads.** Only the first 200 lines or 24,000 bytes of `MEMORY.md` load. Hand-written lines, health and safety facts and manual edits are never moved out, so the file can exceed the limit.
- **Upkeep sends text to a provider.** Capture, organizing and the contradiction check send note text to the provider the bot already uses. They need an engine with a one-shot text call; on others, such as Pi, only expiry and exact-duplicate cleanup run.
- **Other engines keep their own memory.** Hattera currently asks only Claude Code to leave its own auto memory off.
- **You can turn memory off** per bot, and memory upkeep separately. Existing files stay for review.

Read the full [memory guide](docs/memory.md).

</details>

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
    review -->|outcome| outcome
    outcome --> lead
    classDef hub fill:#c2453b,stroke:#922e28,color:#ffffff
    class lead hub
```

Explore [project checks and delegation](docs/verification/README.md).

</details>

## Engines Hattera can run

<details>
<summary>Engine families and providers</summary>

| Engine family | Registered engines |
| --- | --- |
| Native CLI agents | Claude Code, Codex, pi |
| ACP agents | Grok CLI, Gemini CLI, Kimi CLI, Droid, Cursor, OpenCode, Qwen, Hermes, Cline, custom ACP, Antigravity |
| API providers | Grok API, OpenAI-compatible, MiniMax, Mistral, Cerebras, Groq |

Amazon Bedrock and Anthropic-compatible APIs are routes within the OpenAI-compatible driver. Explore [provider coverage](docs/verification/provider-coverage.md), [approval levels](docs/approval-levels.md) and the [development guide](CONTRIBUTING.md).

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
