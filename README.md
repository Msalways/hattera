<div align="center">

<img src="public/hattera-mark.svg" width="72" alt="Hattera logo">

<h1>Hattera</h1>

**Run the coding agents you already use (Claude Code, Codex, Gemini CLI, OpenCode, Cursor) as one team of bots that keep their memory when you switch models.**

A lead bot hands work to teammates on other engines, and each bot's notes stay with the bot, not the engine. Hattera is an app on your own computer that uses the CLIs and accounts you already have.

[![npm version](https://img.shields.io/npm/v/hattera)](https://www.npmjs.com/package/hattera) [![License: MIT and third-party](https://img.shields.io/badge/license-MIT%20%2B%20third--party-blue)](#license)

[Try it](#try-it) | [What you can do](#what-you-can-do) | [Memory](#how-hattera-remembers) | [Opt-in features](#opt-in-delegate-check-review-and-merge)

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

## A team made of the agents you already use

Every bot has its own engine, model, instructions, folder and memory. Make one bot the **Chief of Staff** and it sees the teammates it can reach, hands each a piece of the job, and gets their results back in its own conversation.

```mermaid
flowchart TB
    you(["You"]) --> lead["Lead bot<br/>Chief of Staff"]
    lead --> a["Bot on<br/>Claude Code"]
    lead --> b["Bot on<br/>Codex"]
    lead --> c["Bot on<br/>Gemini CLI"]
    a --> back["Results return<br/>to the lead"]
    b --> back
    c --> back
    back --> you
    classDef accent stroke:#c2453b,stroke-width:2px
    class lead accent
```

Hattera registers 20 engines: three native CLI agents, eleven ACP agents and six API providers. Each still needs its own install or sign-in on your machine. The [full list](#engines-hattera-can-run) is below.

## What you can do

- **Hand a task to a lead.** A Chief of Staff assigns pieces to teammate bots on different engines and brings back what they report.
- **Get a second engine's opinion.** Put two bots on different engines in one room, point the room at your repo, and have both review the same change.
- **Switch models without starting over.** Move a bot from Claude Code to Codex and it keeps its notes. Open them in any editor.
- **Work in a project folder.** A chat in a folder gets Changes and Terminal tabs, and Hattera snapshots the folder before each turn so you can undo that turn's file changes.
- **Set how much each bot may do.** Approval levels are the provider's own permission modes, passed through. A Chief's level carries down to the work it delegates, and only ever raises it.
- **Schedule a Routine.** Run a bot every morning, for example to summarize overnight commits, while Hattera is running.
- **Share one bot over Tailscale.** Let a colleague use a bot you select. The work runs on your installation, and you can approve each request.
- **Beyond code,** attach files and work with documents, SQL, tables and charts, connect MCP servers and skills, and set up voice replies. The built-in browser is experimental and stays off until you enable it.

### Try this first

1. Sign in to two engines you already use, such as Claude Code and Codex, under **Model providers and accounts**.
2. Create one bot on each engine.
3. Create a room with both bots. Set its **Working folder** to a repository, and set the default responder to **Everyone responds**.
4. Make a small change in that repository, then ask the room: "Review my uncommitted changes. List bugs and risks, most serious first."
5. Compare the two reviews. Where they disagree is where to look first.

Both bots start on **Ask for approval**, so file edits and commands wait for you.

## How Hattera remembers

Each bot keeps its memory as Markdown files in its own folder. Hattera loads the core notes before every reply, notices durable facts after a chat goes quiet, tidies nightly, and records changes in a journal you can undo from. Because the notes belong to the bot rather than the engine, switching its model or engine does not reset what it knows.

```mermaid
flowchart TB
    load["<b>Before a reply</b><br/>Core notes and recall"] --> reply["<b>The reply</b>"]
    reply --> capture["<b>After the chat goes quiet</b><br/>Capture facts"]
    capture --> tidy["<b>Nightly</b><br/>Tidy and journal"]
    tidy -.-> load
    classDef accent stroke:#c2453b,stroke-width:2px
    class load,tidy accent
```

How the approach compares, from each product's documentation:

| | Where memory lives | Who writes it | How you manage it |
| --- | --- | --- | --- |
| **Hattera** | Markdown files in the bot's own folder | You, the bot, and capture from eligible 1:1 chats (can be switched off) | Editor, change journal with diffs, one-click undo where the earlier text is kept |
| **Claude Code** | `CLAUDE.md` (it can also read `AGENTS.md`); auto memory under `~/.claude/projects/<project>/memory/` [1] | You, and Claude's auto memory, on by default in local sessions [1] | `/memory` to browse and open memory files and to toggle auto memory [1] |
| **Codex CLI** | `AGENTS.md` instructions [2]; a separate Memories feature [3] | You edit instructions; memory generation and memory use have separate settings [3] | Settings in the config file; a memory unused for 30 days (default) becomes ineligible for consolidation [3] |
| **Gemini CLI** | `GEMINI.md` (global, repo) and private per-project memory [4], [5] | You, and experimental Auto Memory, which only proposes patches [5] | `/memory show` [8]; review diffs in `/memory inbox` before anything is applied [5] |
| **Cursor** | Per-project Memories, managed in Settings [6]; team rules [7] | Memories are generated in the background, with your approval [6] | Settings [6]; admins centrally manage team rules [7] |

Hattera's difference is where the notes belong. They are tied to the bot, so a change of engine under it leaves them in place. The pages cited above do not describe how those tools' memory behaves across a model or engine change.

<sub>Sources: [1] [Claude Code memory](https://code.claude.com/docs/en/memory) · [2] [Codex prompting guide](https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide) · [3] [Codex configuration reference](https://developers.openai.com/codex/config-reference/) · [4] [Gemini CLI memory files](https://geminicli.com/docs/tools/memory/) · [5] [Gemini CLI Auto Memory](https://geminicli.com/docs/cli/auto-memory/) · [6] [Cursor changelog: Memories](https://cursor.com/changelog/page/16) · [7] [Cursor 2.0 changelog](https://cursor.com/changelog/2-0) · [8] [Gemini CLI memory management](https://geminicli.com/docs/cli/tutorials/memory-management/)</sub>

<sub>Compared from each product's documentation on 26 December 2026. This compares documented features, not measured recall. Cursor's site now presents it as Grok Build; the cited Memories entries are from its 2025 changelog. The Gemini CLI pages carry a notice that Antigravity CLI replaced it for unpaid-tier and Google One users on 18 June 2026. Hattera's side is described in [the memory guide](docs/memory.md).</sub>

[1]: https://code.claude.com/docs/en/memory
[2]: https://developers.openai.com/cookbook/examples/codex/codex_prompting_guide
[3]: https://developers.openai.com/codex/config-reference/
[4]: https://geminicli.com/docs/tools/memory/
[5]: https://geminicli.com/docs/cli/auto-memory/
[6]: https://cursor.com/changelog/page/16
[7]: https://cursor.com/changelog/2-0
[8]: https://geminicli.com/docs/cli/tutorials/memory-management/

## What's new in 3.1.0

- **Commands inside the turn.** A turn's commands now appear in its own footer instead of a floating card, and a long command no longer cuts off its tool's name.
- **No hanging on a signed-out engine.** A chat turn no longer starts on an engine known not to run it. It ends at once with a row naming the engine and offering its setup, and sign-in is read per model.
- **More routing, opt-in.** Project check commands, check status, risk-based review with rework and project memory for the lead arrived for the [opt-in routing features](#opt-in-delegate-check-review-and-merge).

[Full changelog since 3.0.0](https://github.com/Msalways/hattera/compare/v3.0.0...v3.1.0)

## Opt-in: delegate, check, review and merge

Everything above works on a default install. The features below are off until you turn them on. Add this to `config.json` in your Hattera data folder (`~/.hattera`, or `~/.openmausbot` if you upgraded from OpenMausBot) and restart Hattera:

```json
{ "features": { "routingSpine": true } }
```

With it on, a lead can:

- **Delegate** a slice to a model chosen from your model pool, with a run record of the requested and actual model.
- **Run checks** from project test commands, set on the project page in Settings, and report each result as passed, failed, not run or unchecked.
- **Request a risk-based review** that can send blocking findings back for rework.
- **Merge** its finished pieces: Hattera itself merges the slice worktrees and runs the project's checks after each merge.
- **Reroute** a delegated run that hits an account limit to the next candidate the router picks, never above the failed run's tier.

Hattera records these states. It does not decide that a result is correct.

<details>
<summary>How a delegated result moves through checks and review</summary>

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
    review -->|no findings| outcome
    outcome --> lead
    classDef hub fill:#c2453b,stroke:#922e28,color:#ffffff
    class lead hub
```

</details>

## Engines Hattera can run

<details>
<summary>Engine families and providers</summary>

| Engine family | Registered engines |
| --- | --- |
| Native CLI agents | Claude Code, Codex, pi |
| ACP agents | Grok CLI, Gemini CLI, Kimi CLI, Droid, Cursor, OpenCode, Qwen, Hermes, Cline, custom ACP, Antigravity |
| API providers | Grok API, OpenAI-compatible, MiniMax, Mistral, Cerebras, Groq |

Amazon Bedrock and Anthropic-compatible APIs are routes within the OpenAI-compatible driver. See [provider coverage](docs/verification/provider-coverage.md).

</details>

<details>
<summary>Limits and fine print</summary>

- **A remote provider receives the data sent to it.** Shared bot work runs on its owner's installation. See [how shared execution works](docs/verification/shared-execution.md).
- **Registered is not signed in.** Each engine needs its own install or sign-in on your machine.
- **Approvals are the provider's.** Hattera does not judge an action itself. See [approval levels](docs/approval-levels.md).
- **Undo is best effort.** Turn snapshots are a convenience: if git fails on a folder, snapshots stop for that bot for the rest of the session.
- **Memory capture is selective.** It reads one-to-one chats only. Rooms, failed turns and turns started by other bots or by Hattera itself are skipped, and a forced quit can lose a capture that was still pending. Hattera does not promise that a given fact is captured.
- **Some journal entries cannot be undone:** those whose earlier text held a credential, and those whose earlier text was too large to keep.
- **The size limit applies to what loads.** Only the first 200 lines or 24,000 bytes of `MEMORY.md` load. Hand-written lines, health and safety facts and manual edits are never moved out, so the file can exceed the limit.
- **Memory upkeep sends text to a provider.** Capture, organizing and the contradiction check send note text to the provider the bot already uses. They need an engine with a one-shot text call; on others, such as pi, only expiry and exact-duplicate cleanup run.
- **Other engines keep their own memory.** Hattera currently asks only Claude Code to leave its own auto memory off.
- **You can turn memory off** per bot, and memory upkeep separately. Existing files stay for review.

Read the full [memory guide](docs/memory.md).

</details>

Docs: [memory](docs/memory.md) | [providers](docs/verification/provider-coverage.md) | [MCP servers](docs/custom-mcp-servers.md) | [schedules](docs/routine-schedules.md) | [approvals](docs/approval-levels.md) | [shared execution](docs/verification/shared-execution.md) | [development guide](CONTRIBUTING.md)

## License

Hattera's own work is MIT licensed: [LICENSE](LICENSE). Inherited code retains its license in [third_party/openmausbot/LICENSE](third_party/openmausbot/LICENSE), alongside the attribution in [NOTICE](NOTICE).

## Credits

Hattera began from OpenMausBot by Milind Soni and contributors (Apache-2.0) and has since gone its own way.
