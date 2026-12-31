# Keeping the provider's prompt cache

A provider stores the start of a request and reads it back at the next one. The
start is, in order: the tool list, the instructions, the conversation. One byte
that differs makes it process everything after that byte again, which in a long
conversation is nearly all of it. So on every engine:

- **The tool list is the same on every turn of a direct chat.** A tool that a
  turn may not use is still listed, and the server refuses the call. No bot id
  is in the list, so two bots with the same tools can share it. All engines get
  the list from one place, `server/drivers/agents-catalog.ts`.
- **The list is short.** It is read again at every step, so the long tools that
  set Hattera up (routines, bots, profiles, tool servers) wait behind one,
  `more_tools`, which names them, tells what one takes and runs it
  (`server/drivers/more-tools.ts`). What a bot works, hands over or remembers
  with never waits. Which ones wait is written down and not worked out from use:
  a list that followed use would differ from chat to chat and from bot to bot,
  and nothing could be shared. A bot whose tools its owner chose is shown its
  whole list.
- **What changes goes in the turn's message, never in the instructions.** Memory,
  the roster and similar notes are the volatile half of the prompt
  (`VOLATILE_SECTIONS` in `server/system-prompt.ts`). A changed half arrives as a
  labelled note in front of the message, once.

`server/drivers/prompt-split.ts` holds the shared parts of the second rule. How
each engine follows it, also when its process has closed and starts again:

| Engines | Lasting instructions | Changed notes | Test |
|---|---|---|---|
| Claude | At launch, with the notes of that moment. The next process on the conversation gets the same bytes (`LaunchPrompts`) | In the message | `server/drivers/claude.test.ts` |
| Codex | Developer instructions, without notes | In the message | `server/drivers/codex.test.ts`, `server/drivers/codex-instructions.test.ts` |
| ACP engines (OpenCode, Gemini, Grok, Kimi, Qwen, Cursor, Droid, Cline, Hermes, Antigravity, custom) | In the session's first message | In the message | `server/drivers/acp/acp.test.ts` |
| pi | In the session's first message | In the message | `server/drivers/pi.test.ts` |
| API engines (OpenAI-compatible, Grok, Mistral, Groq, Cerebras, MiniMax) | System message, without notes | In the message, and replayed as sent | `server/drivers/openai-compat.test.ts` |

A new engine has to follow both rules, with a test of its own.

## The tools of a bot's plugins

A model reads the definition of every listed tool at every step. So the tools of
all of a bot's plugins are counted together, before the engine starts
(`listed` in `server/connections/gateway.ts`). Up to 40 tools and about 10,000
tokens they are listed. Above that the smallest plugins stay listed for as long
as they fit, and the others are searched with `search_tools`, `describe_tool`
and `call_tool` (`server/mcp-directory.ts`). The same plugins always get the
same answer, so a conversation's tool list stays as it was.

This is only for engines that do not search tools themselves. Each one says so
with `searchesTools`; leave it out when it is not known.

| Engine | Searches tools itself | Known from |
|---|---|---|
| Claude Code | Yes | Its documentation |
| Codex, own login or Company | Yes | Its hosted `tool_search` |
| Codex on a ChatGPT plan | No | `chatgptPlanCodexArgs` |
| Cursor | Yes | Its publisher's description |
| Grok | Yes | Its `search_tool` and `use_tool` |
| OpenCode | From version 2 | Its documentation (`codemode`) |
| Qwen | From 0.15.11 | Its code |
| Hermes | From 0.16.0 | Its code |
| Gemini | No | Measured with version 0.1.11: all 90 tools of three plugins were sent |
| Kimi, Cline, Droid, Antigravity, custom | Not known, so Hattera searches | |
| Pi, API engines | No | They list what they are given |

With the search on, an engine asks before `call_tool`. The card, a kept answer and
the rule for sends all see the tool that it runs. On ACP the agent's own "always
allow" is not offered for it, because it would cover every tool of the plugin
(`server/drivers/acp/searched-call.ts`).

## When Claude gets fresh instructions

A Claude process closes after ten quiet minutes. The next one repeats the last
launch's instructions, unless:

- the lasting instructions, model, account, folder, MCP servers or CLI changed;
- the conversation was reset, or is another one;
- 55 minutes passed since its last turn: the provider keeps a cache for an hour
  at most, so nothing would be saved;
- Hattera itself restarted. The instructions are kept in memory only.

When an engine shortens a conversation, notes may be gone with the old messages,
so the next turn tells them again. On Claude those are the notes told since the
launch; the others keep none in their instructions. A message to Claude that
starts with `/` is a command of the engine and carries no note; the message
after it does.

## Check

```sh
pnpm exec vitest run server/drivers/prompt-split.test.ts server/drivers/claude.test.ts server/drivers/agents-catalog-wire.test.ts server/drivers/more-tools.test.ts
pnpm exec vitest run server/drivers/codex.test.ts server/drivers/codex-instructions.test.ts server/drivers/pi.test.ts server/drivers/acp/acp.test.ts server/drivers/openai-compat.test.ts
pnpm exec vitest run server/mcp-directory.test.ts server/mcp-remote-proxy.test.ts server/connections/gateway.test.ts server/drivers/acp/searched-call.test.ts
pnpm exec vitest run server/direct-coordination.e2e.test.ts
```

The first three lines use fake engines and start no server. The fourth starts
isolated ones: see [docs/ci.md](../ci.md#tests-and-scripts-that-start-a-server).
None of them proves what a real provider stores. For that, compare the
**Processed** column of the [token benchmark](../../evals/live/token-bench/README.md)
before and after a change; its second request comes after the process has closed.
