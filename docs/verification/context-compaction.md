# Conversation context compaction

Long direct conversations can summarize older exchanges before the next turn.
The full transcript, its branches and attachments are retained. The new session
gets a bounded summary plus recent exchanges; later turns resume that session.
A visible, expandable note explains what was summarized, even with tool chips off.

## Exercise the real path

```sh
pnpm exec vitest run server/context-compaction.e2e.test.ts
pnpm exec vitest run server/context-rebuild.test.ts server/compaction-summary.test.ts server/context-budget.test.ts server/delta-context.e2e.test.ts
pnpm exec vitest run server/drivers/review-coverage.test.ts server/drivers/codex-review.test.ts server/drivers/pi-review.test.ts server/drivers/acp/review.test.ts
pnpm exec vitest run server/store.test.ts server/config.test.ts src/components/DigestChip.test.ts
pnpm test:packaged-server
```

The API fixture launches the shared isolated server and fake engine. It uses
`control-hattera` for create, send, wait, edit and Stop. Its new manual operation is
`POST /api/bots/:id/compact` with `{ "threadId": "owned-thread-id" }`; this uses
normal turn admission, returns 202, and completes through that thread's ordinary
busy/idle state. The route accepts no agent-written summary or file path.
There is not yet a dedicated manual-compaction button in the app.

Evidence covers:

- Automatic compaction keeps the two latest exchanges and the incoming request.
- A completed turn retains the driver's latest-prompt measurement, separately from summed input tokens.
- Claude compaction leaves headroom before the selected account's numeric native threshold, including after a previous compaction; `auto` and `off` do not invent a numeric native limit.
- Manual compaction executes no additional agent turn and retains the original messages.
- A repeated request at the same compacted tip is a no-op.
- Restart before the next send retains the summary and replaces the native session once.
- A later send keeps that replacement session instead of injecting the summary again.
- Editing an old message replays its selected branch, not the abandoned summary.
- Stop aborts a hanging helper without a late record; a new send still works.
- Private session bookkeeping stays off the task wire shape; stored summaries redact secrets.

Each API fixture retains exact requests, waits and bounded transcripts in
`<server-log>.context.json`, prints that location, and closes its exact child and
temporary home. No live account, computer or user workspace is touched.

## Bounds and limitations

`context` settings in config.json are optional. `autoCompact: false` disables
automatic folding, `compactAt` is a fraction below 1 or a token count, and
`rebuildBytes` controls replay size (default 24,000 bytes). Context-only settings
do not reload provider processes. The default threshold is 80% of the known
model window; a real latest-prompt measurement wins over a transcript estimate.
Every step reads the whole conversation again, so 200,000 tokens is the limit
however large the window is (`CHAT_LIMIT_TOKENS` in `server/context-budget.ts`):

| Engine | What shortens the conversation | To change it |
|---|---|---|
| Claude | Claude Code, given the limit at launch | `OMB_CLAUDE_AUTOCOMPACT` on the account |
| Codex | Codex, given the limit with each thread | `model_auto_compact_token_limit` in Codex's own configuration, which always wins, or `OMB_CODEX_AUTOCOMPACT` on the account |
| Every other engine | Hattera, between turns; the engine may do so itself first | `context.compactAt`, which may be above the limit |

Both account settings take a token count from 100,000 to 1,000,000, `auto` to
leave it to the engine, or `off`. When Codex has shortened a conversation, the
next turn brings the current memory and roster notes again, as on every engine.
Summed input tokens across tool rounds are never treated as context size.
For Claude, the threshold and post-compaction regrowth floor also leave 10%
headroom below the selected account's numeric native-compaction setting.
That account's setting takes precedence over the inherited launch environment.
Native `auto`/`off` settings supply no known numeric bound; other engines keep
their own model-window threshold, up to the limit above. The native CLI setting
itself is unchanged.

How the summary is written is the same on every engine:

- **Who writes it.** With model routing on, the model the router picks. With it
  off, the bot's own engine: its text call, or its isolated tool-free call when
  it has none (`toolFreeText` in `server/drivers/review-call.ts`).
  `server/drivers/review-coverage.test.ts` fails for an engine that has neither.
- **All of it is read.** One call reads at most 60,000 bytes, so a longer
  conversation is read in parts, three at a time and twelve at most. What is
  older than that, a part that fails, and everything after 60 seconds is
  excerpted instead, and labelled so.
- **Without any model** there is an excerpt of each older message, the person's
  first, and longer ones of the newest.
- **Size.** 6,000 to 16,000 bytes: a quarter of what it stands for, and at most a
  tenth of the model's window. It comes on top of the default `rebuildBytes`,
  so it costs no recent message; a `rebuildBytes` you set covers both.
- **Details** that are missing stay in the saved conversation, and the summary
  tells the bot to look there with `session_search`.

The spend limit is checked before each call. An engine's own text call books its
tokens to the bot; the isolated call does not report any. Summaries are not
verified facts and can omit details.

This slice covers direct threads. It does not add channel compaction, change
provider-native compaction, prove live-model summary quality, or ship native
iOS/Android compaction controls. The renderer test checks note markup and escaping,
not a real browser click. Native mobile indicators remain separate PR work.
