# A turn

A turn is one message and everything that follows until the answer is saved. Hattera stores the message, puts together what the engine needs, hands it over through a driver, and turns the engine's events into messages on disk and live updates on the page.

Every engine sits behind one contract, so the steps are the same for Claude Code, Codex, an ACP agent or an API model. The HTTP request does not wait for the answer: it returns once the message is stored or queued, and the rest runs in the background.

This page follows a message you type in a one-to-one chat. Rooms and delegated work start their turns differently: see [Team work](team-work.md).

## The whole path

```mermaid
sequenceDiagram
    participant P as Page
    participant S as Server
    participant D as Driver
    participant E as Engine
    participant F as Data folder
    P->>S: POST message
    alt bot is free
        S->>F: store message
        S-->>P: 202, message
    else bot is busy
        S->>D: steer into the running turn
        S->>F: or keep it in the queue
    end
    S->>S: memory, tools, recall, history
    S->>D: sendTurn
    D->>E: prompt and tools
    loop until the turn ends
        E-->>D: text, tool calls
        D-->>S: runtime events
        S->>F: rows and final text
        S-->>P: live events
    end
    opt engine asks for approval
        S-->>P: card
        P->>S: answer
        S->>D: respondToRequest
    end
    S->>S: start queued message, if any
```

## Step by step: accepting the message

1. **Route.** `POST /api/bots/:id/messages` checks the body, the chat and the bot, and calls `acceptDirectSend`. That is the one path a person's direct message takes. A Live call uses it too. [`server/runtime.ts`](../../server/runtime.ts)
2. **Same message twice.** The page sends an id with each message. When a request is repeated after a network error, the server finds the first one by that id and does not run it again. [`server/send-idempotency.ts`](../../server/send-idempotency.ts)
3. **Free or busy.** One function decides what happens to a message: start, steer or queue. [`server/admission.ts`](../../server/admission.ts)
   - **Start** when the bot and the chat are free.
   - **Steer** when a turn is running and the engine can take words in the middle of it. Messages with images are not steered. If it is not known whether the engine took the words, they are not queued as well, because they may already be at work.
   - **Queue** in every other case.
4. **Queue.** Queued messages are saved on disk and stay out of the transcript until they start. When the running turn ends, messages that one person sent shortly after each other start together as one turn. Later ones wait for that turn to end. A failed or stopped turn does not throw them away. [`server/steer-queue.ts`](../../server/steer-queue.ts)

## Step by step: putting the turn together

`startTurn` in [`server/runtime.ts`](../../server/runtime.ts) first refuses what cannot run, such as a turn past the spend limit or on an engine that is not available. Then it stores your message, marks the chat as working, and does the rest in the background.

1. **Shorten a long chat.** When the conversation is near its limit, older exchanges are folded into a summary and the last two stay word for word. Claude Code and Codex are given the limit and shorten by themselves, also inside a turn. For other engines Hattera does it, by default at 200,000 tokens or 80% of the model's window, whichever is less. [`server/context-budget.ts`](../../server/context-budget.ts), [`server/compaction-summary.ts`](../../server/compaction-summary.ts)
2. **Resume or rebuild.** If this engine already has a session for the chat, it is resumed. After an edit of an earlier message, a switch to another engine or a new summary, a new session gets the history again, by default at most 24,000 bytes of it. Engines that keep a record of what they were given get only the messages they have not seen. [`server/turn-context.ts`](../../server/turn-context.ts), [`server/context-rebuild.ts`](../../server/context-rebuild.ts), [`server/delta-context.ts`](../../server/delta-context.ts)
3. **Tools.** Connected apps, browser, computer, data and Hattera's own tools are added, each only when the driver says it can mount them. See [Connected apps](connected-apps.md).
4. **Folder.** The chat is pinned to its working folder. An explicit project folder gets a snapshot first, so that the turn's file changes can be undone.
5. **Instructions.** One builder makes the system prompt for every turn, from sections such as the role, About me, memory, skills and teammates. It has two halves. What changes in the middle of a chat, such as memory, is kept apart from the rest, so that the provider can reuse its cached start. [`server/turn-request.ts`](../../server/turn-request.ts), [`server/system-prompt.ts`](../../server/system-prompt.ts), [`server/drivers/prompt-split.ts`](../../server/drivers/prompt-split.ts)
6. **Recall.** Matching passages from notes and earlier chats go in front of this message, not into the system prompt, because they change nearly every turn. See [Memory](memory.md). [`server/recall.ts`](../../server/recall.ts)

## Step by step: running it

1. **Hand over.** The server calls `sendTurn` on the adapter. The contract is small: send, interrupt, answer a request, and report events. Steering and a few others are optional, and each driver states what it can do. [`server/contracts.ts`](../../server/contracts.ts)

   | Driver | How it talks to the engine |
   | --- | --- |
   | [`claude.ts`](../../server/drivers/claude.ts) | The `claude` program, with streamed JSON in both directions |
   | [`codex.ts`](../../server/drivers/codex.ts) | The `codex` program, over its app-server protocol |
   | [`acp/core.ts`](../../server/drivers/acp/core.ts) | Any agent that speaks the Agent Client Protocol; each one adds a small file of its own |
   | [`openai-chat.ts`](../../server/drivers/openai-chat.ts) | API models. Hattera sends the history and runs the tool calls itself |

2. **Events come back.** All drivers report the same kinds of events into one bus. It writes them to a log per chat, with secrets masked, and joins streamed text for up to 50 ms before passing it on. [`server/harness/bus.ts`](../../server/harness/bus.ts)
3. **Events become messages.** A subscriber in [`server/runtime.ts`](../../server/runtime.ts) stores finished text as the bot's message, one row per tool call with its result, and the engine's session id for the next turn. Streamed fragments are shown live and not stored.
4. **Approvals.** The engine's own permission mode decides first. What it leaves open arrives as a request. Full access and commands you saved as always allowed are answered at once; anything else becomes a card in the chat, and the turn waits. Questions always go to a person. [`server/auto-approve.ts`](../../server/auto-approve.ts), [`server/command-allowlist.ts`](../../server/command-allowlist.ts), [`server/decision-log.ts`](../../server/decision-log.ts)
5. **End.** `turn.completed` marks the final answer, books the tokens, sets the chat to idle, notifies you, and starts what was queued.
6. **When the chat goes quiet.** After two minutes without a new message, one model call reads the finished turns and may add facts to memory. See [Memory](memory.md). [`server/memory-upkeep.ts`](../../server/memory-upkeep.ts)

## When something breaks

**The engine loses its connection.** A driver tries again only for errors that pass, such as a reset connection, a rate limit or an overloaded provider, and only while it can tell that the work has not begun. There are at most three tries, with about one and then three seconds between them. A wrong key, a used-up quota or an unknown model is not tried again. [`server/drivers/retry.ts`](../../server/drivers/retry.ts)

| Driver | Tries again until |
| --- | --- |
| Claude Code | anything was streamed |
| Codex | the turn was acknowledged, or text was streamed |
| ACP agents | the message was given to the agent |
| API models | a word of the answer came, or a tool was called |

**The engine no longer knows the session.** The turn is sent once more, with the history, only when the engine refused the session before it accepted the message. [`server/resume-recovery.ts`](../../server/resume-recovery.ts)

**The engine goes silent.** A turn with no event at all for 20 minutes is stopped. Waiting for your answer does not count. [`server/turn-watchdog.ts`](../../server/turn-watchdog.ts)

**The page loses its connection.** Live updates carry a number. The page reconnects with the last one it saw, and the server sends what came after it from its last 500 updates. If that is not enough, the page loads the state again. [`server/sse-replay.ts`](../../server/sse-replay.ts), [`src/lib/live-events.ts`](../../src/lib/live-events.ts)

**Hattera restarts.** Each running turn is noted on disk when it starts and struck out when it ends. What is left at the next start was cut off. The chat says so, a tool call without an answer is marked as of unknown outcome, **Needs you** lists it, and the bot's next turn is told once. Nothing is sent again. Queued messages that had not started do start. [`server/cut-turns.ts`](../../server/cut-turns.ts)

## What is where

| Part | File | Test |
| --- | --- | --- |
| Accept, steer, queue | [`server/admission.ts`](../../server/admission.ts), [`server/steer-queue.ts`](../../server/steer-queue.ts) | [`server/admission-golden.test.ts`](../../server/admission-golden.test.ts), [`server/steer-queue.test.ts`](../../server/steer-queue.test.ts) |
| Repeated requests | [`server/send-idempotency.ts`](../../server/send-idempotency.ts) | [`server/send-idempotency.test.ts`](../../server/send-idempotency.test.ts) |
| History for the engine | [`server/context-rebuild.ts`](../../server/context-rebuild.ts), [`server/delta-context.ts`](../../server/delta-context.ts) | [`server/context-rebuild.test.ts`](../../server/context-rebuild.test.ts), [`server/delta-context.test.ts`](../../server/delta-context.test.ts) |
| System prompt | [`server/system-prompt.ts`](../../server/system-prompt.ts) | [`server/system-prompt.test.ts`](../../server/system-prompt.test.ts) |
| Drivers | [`server/drivers/`](../../server/drivers) | [`claude.test.ts`](../../server/drivers/claude.test.ts), [`codex.test.ts`](../../server/drivers/codex.test.ts), [`acp.test.ts`](../../server/drivers/acp/acp.test.ts), [`openai-chat.test.ts`](../../server/drivers/openai-chat.test.ts) |
| Event bus | [`server/harness/bus.ts`](../../server/harness/bus.ts) | [`server/harness/bus.test.ts`](../../server/harness/bus.test.ts) |
| Approvals | [`server/auto-approve.ts`](../../server/auto-approve.ts) | [`server/auto-approve.test.ts`](../../server/auto-approve.test.ts) |
| Dropped connection | [`server/drivers/retry.ts`](../../server/drivers/retry.ts) | [`server/dropped-connection.e2e.test.ts`](../../server/dropped-connection.e2e.test.ts) |
| Restart | [`server/cut-turns.ts`](../../server/cut-turns.ts) | [`server/cut-turns.e2e.test.ts`](../../server/cut-turns.e2e.test.ts) |

In the data folder, messages and the queue are in `messages.db`, bots and their session ids in `bots.json`, running turns in `running-turns.json`, and the event logs in `events/`. The code for the first two is [`server/message-db.ts`](../../server/message-db.ts) and [`server/store.ts`](../../server/store.ts).

## Known limits

- Once an engine has begun, a dropped connection ends the turn. Hattera does not repeat work that may already have been done, so you send the message again.
- After a restart, Hattera cannot tell whether a tool call without an answer was carried out. It says so and leaves the check to you.
- What an engine can do differs. Without live steering, a message you send during a turn waits for its end.
- A rebuilt session gets a bounded part of the history, not all of it. Long tool output from earlier turns is not brought back.
- Most of the path is wired in one very large file, [`server/runtime.ts`](../../server/runtime.ts). The parts linked above are separate so that they can be tested alone.
