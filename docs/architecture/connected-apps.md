# Connected apps

You connect an app once, and every engine uses that one connection. An engine is never given the app's address or sign-in. It gets an address on Hattera's own server, and Hattera passes each call on.

That keeps the sign-in in one place, makes a change count at once for bots that are working, and gives every engine the same behaviour. An app that crashes its helper touches no other app and no chat.

This page is about the code. To add a server, sign in or choose which bots may use it, read [MCP servers](../custom-mcp-servers.md). Apps connected through Composio are mounted on their own path: see [Composio](../composio.md).

## The whole path

```mermaid
flowchart LR
    engine["Engine<br/>any kind"] -->|"Hattera's address,<br/>key of this turn"| gate["<b>App gateway</b><br/>server/connections/"]
    settings[("Settings")] --> gate
    signin[("Sign-ins")] --> gate
    gate --> check{"Turn active, app<br/>allowed, settings<br/>unchanged?"}
    check -->|"no"| refuse["Not performed,<br/>with the reason"]
    check -->|"yes"| helper["<b>Helper</b><br/>one per connection"]
    helper -->|"asks again<br/>before sending"| gate
    helper --> remote["App by address"]
    helper --> program["Program on<br/>this computer"]
    gate --> log[("Call log")]
    classDef accent stroke:#c2453b,stroke-width:2px
    class gate,helper accent
```

## What an engine gets, and what it does not

| It gets | It never gets |
| --- | --- |
| An address on Hattera's server, one for each connection | The app's own address |
| A key that belongs to this conversation and works while its turn runs | The sign-in, tokens or headers of the app |
| The edition of the connection: a random id that changes with its settings | The command, arguments or environment of an app that is a program |
| The app's tools, or three tools to search them | |

## Step by step: starting a turn

1. **Mount.** For each app this bot may use, the gateway makes the address, the key and the edition. An app that still needs a sign-in is left out. [`server/connections/gateway.ts`](../../server/connections/gateway.ts)
2. **Open.** Hattera opens the apps before the engine starts. An app has up to 30 seconds the first time, and 5 seconds if it failed the last time. After 2 seconds the chat says what it is waiting for.
3. **Go on without.** An app that cannot be used does not stop the turn. The bot is told in its instructions which one is missing, and you are told once per conversation, and again when that changes. [`server/connections/missing.ts`](../../server/connections/missing.ts)
4. **Decide what is listed.** For engines that cannot search tools themselves, large tool lists are replaced by a search. See [the tool menu](#the-tool-menu).
5. **Hand over.** Each driver writes the addresses in the form its engine reads. For API models Hattera is the client itself. [`server/drivers/claude.ts`](../../server/drivers/claude.ts), [`server/drivers/codex.ts`](../../server/drivers/codex.ts), [`server/drivers/acp/core.ts`](../../server/drivers/acp/core.ts), [`server/drivers/chat-mcp-tools.ts`](../../server/drivers/chat-mcp-tools.ts)

## Step by step: one call

1. **Arrive.** The route checks that the turn is active, that this bot has the app now, and that the edition is the current one. Between turns the answer is "not working on anything now" with status 503. It is not 401, because an engine could read that as a request to sign in. [`server/routes/connections.ts`](../../server/routes/connections.ts)
2. **Read only the frame.** The gateway reads what a message asks for and which tool it names. It does not parse the whole message, which can be up to 32 MB. [`server/connections/frame.ts`](../../server/connections/frame.ts), [`server/connections/json-text.ts`](../../server/connections/json-text.ts)
3. **Answer at once.** The reply is an event stream that starts straight away and carries a comment every 15 seconds. A long call then does not run into an engine's limit for silence. If the engine goes away, its call is cancelled.
4. **Pass to the helper.** Each connection has one helper process. It starts with the first call and stops after ten idle minutes, but never while a turn of a conversation that uses it is running. [`server/connections/supervisor.ts`](../../server/connections/supervisor.ts), [`server/connections/child.ts`](../../server/connections/child.ts)
5. **Check again.** Just before the call leaves for the app, the helper asks whether it still may. An app that was removed, edited or taken from the bot while the call waited is not called.
6. **Call the app.** The handshake is Hattera's own, with only the fields the protocol defines, because some servers refuse the extra ones that engines add. An app reached by address is called over HTTP. A program is started once per conversation, in that conversation's folder. [`server/mcp-http.ts`](../../server/mcp-http.ts), [`server/connections/program.ts`](../../server/connections/program.ts)
7. **Return.** A failure of the app comes back as an error inside the answer, without addresses or header values. The only repeat is one more try with a renewed sign-in, after the app answered 401.
8. **Log.** One row in `hattera.db` says which bot called what, how it ended and how long it took. Arguments and answers are not in it. [`server/connections/call-log.ts`](../../server/connections/call-log.ts)

## When a helper fails

- It starts again with a growing wait. After three crashes in ten minutes the connection counts as failed, and each call is told when it can be tried again.
- A call that had not left waits for the next helper.
- A call that had left ends as "outcome unknown" and is never sent again, since the app may have carried it out.
- A helper that stops answering is ended, which counts as a crash.

## Sign-in

Sign-in runs in your browser, or with a code on another device when that is set for the server. The tokens are kept in their own file, `mcp-oauth.json`, and not in `config.json`. They are bound to the server's address, so a changed address does not get the old token. Before a call, a sign-in that is about to end is renewed. Signing in or out gives the connection a new edition. [`server/mcp-oauth.ts`](../../server/mcp-oauth.ts), [`server/mcp-oauth-store.ts`](../../server/mcp-oauth-store.ts), [`server/mcp-oauth-discovery.ts`](../../server/mcp-oauth-discovery.ts)

## The tool menu

Many engines put every tool definition into every model call, so large lists cost tokens before any work is done. Three things keep the start small.

1. **Search in place of a list.** A server with more than 40 tools, or more than 100,000 characters of definitions, is replaced by `search_tools`, `describe_tool` and `call_tool`. The same happens when a bot's servers and Hattera's own tools are together over 40 tools or 40,000 characters. The smallest servers stay listed first. Search ranks by words, without a model call, and every tool stays within reach of `call_tool`. [`server/mcp-directory.ts`](../../server/mcp-directory.ts), [`server/mcp-remote-proxy.ts`](../../server/mcp-remote-proxy.ts)
2. **Leave it to engines that can.** Some engines hold tools back and search them by themselves, Claude Code among them. They get each server whole.
3. **Packs for Hattera's own tools.** They are grouped by purpose, such as routines, rooms or memory. Some are shown from the start and the rest stand behind one menu tool. A pack decides what is shown, never what is allowed. The choice does not depend on a message, so that the provider's cached start stays the same. [`server/packs.ts`](../../server/packs.ts), [`server/drivers/more-tools.ts`](../../server/drivers/more-tools.ts)

Long results are also cut, by default at 8,000 characters. The whole text is saved in the data folder for about a day, and the bot is told where. This applies to apps that are programs, not to apps reached by address. [`server/mcp-gate.ts`](../../server/mcp-gate.ts), [`server/mcp-trim.ts`](../../server/mcp-trim.ts), [`server/mcp-result-trim.ts`](../../server/mcp-result-trim.ts)

## What is where

| Part | File | Test |
| --- | --- | --- |
| Addresses, editions, opening | [`server/connections/gateway.ts`](../../server/connections/gateway.ts) | [`server/connections/gateway.test.ts`](../../server/connections/gateway.test.ts) |
| Checks and answers | [`server/routes/connections.ts`](../../server/routes/connections.ts) | [`server/routes/connections.test.ts`](../../server/routes/connections.test.ts) |
| Helpers and crashes | [`server/connections/supervisor.ts`](../../server/connections/supervisor.ts) | [`server/connections/supervisor.test.ts`](../../server/connections/supervisor.test.ts) |
| Apps that are programs | [`server/connections/program.ts`](../../server/connections/program.ts) | [`server/connections/program.test.ts`](../../server/connections/program.test.ts), [`server/app-programs.e2e.test.ts`](../../server/app-programs.e2e.test.ts) |
| Missing apps | [`server/connections/missing.ts`](../../server/connections/missing.ts) | [`server/connections/missing.test.ts`](../../server/connections/missing.test.ts) |
| Call log | [`server/connections/call-log.ts`](../../server/connections/call-log.ts) | [`server/connections/call-log.test.ts`](../../server/connections/call-log.test.ts) |
| Sign-in | [`server/mcp-oauth.ts`](../../server/mcp-oauth.ts) | [`server/mcp-oauth.test.ts`](../../server/mcp-oauth.test.ts) |
| Search in place of a list | [`server/mcp-directory.ts`](../../server/mcp-directory.ts) | [`server/mcp-directory.test.ts`](../../server/mcp-directory.test.ts) |
| Packs | [`server/packs.ts`](../../server/packs.ts) | [`server/packs.test.ts`](../../server/packs.test.ts) |
| Which tools a bot may use | [`server/mcp-gate.ts`](../../server/mcp-gate.ts) | [`server/mcp-gate.test.ts`](../../server/mcp-gate.test.ts) |
| The whole path | | [`server/app-gateway.e2e.test.ts`](../../server/app-gateway.e2e.test.ts) |

## Known limits

- An app cannot ask you something in the middle of a call, list your folders or use the bot's model. Hattera refuses such requests, and the bot is told.
- After ten idle minutes an app's session ends. An app that remembers things only within a session starts fresh at the next call.
- The cut for long results does not cover apps reached by address. A very long answer from one of those goes to the engine whole.
- A call with an unknown outcome has to be checked in the app itself. Hattera cannot ask the app what happened to it.
- Search ranks by words. A tool whose name, description and inputs share no word with the query is not found that way.
