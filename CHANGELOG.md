# Changelog

Every published version is on [npm](https://www.npmjs.com/package/hattera?activeTab=versions).
This file says in plain words what each one changed, newest first.

## Not published yet

### Less text for the same work

- A bot is shown the instructions and tools its role needs. The rest waits in
  a menu it can open.
- The bot that did the work fixes it first, in the same chat. After a
  second failed check it can move to a stronger model.
- The lead gets one full report for each job.
- Helpers search many files and bring back a short answer.
- Levels move with results, and the check fits the risk of the work.

### Bring your setup

- Hattera finds the rules, skills and notes you already have in your other AI
  tools on this computer and takes over what you tick. Those tools keep their
  files, and you can take it all out again.
- A model can say your rules clearer. A second check compares old and new, and
  you see both before anything changes.

### More ways to connect

- Claude: a long-lived token, Amazon Bedrock, Google Vertex AI or Microsoft
  Foundry. Gemini CLI: a key or Vertex AI. Kimi: a key. All from **Settings**,
  without a terminal.
- Codex with an OpenAI key is an entry of its own, so a ChatGPT plan is never
  billed per use by surprise.
- Amazon Bedrock can use the AWS sign-in of the computer Hattera runs on.
- The usage page shows only the accounts that are connected or have reported
  usage, and names the others in one line.

### Apps and routines

- A card with a sign-in for more apps, and a sign-in by code.
- A routine can start when something new happens in a connected app.

### Also

- The old usage statistics key is gone. Hattera sends no usage statistics.
- The phone app is marked as in development.
- A note with several lines stays in one piece: it expires, moves, merges and
  is crossed out with all its lines.
- A bot's Memory switch also covers Hattera's knowledge, in chats, rooms and
  delegated work. Your standing rules still go with delegated work.
- The bots' built-in browser is Chromium 159 instead of 153, with the security
  fixes of the versions in between. The desktop download grows by 7 to 12 MB.

## 3.2.0

- One connection per app, for every engine, for all your bots or only some.
- One form for routines, with versions, a separate step to turn them on, and a
  hold when something changed.
- A bot's lasting change is checked and can be undone, instead of waiting for
  a click.
- After a dropped connection or a restart, the chat says what was cut off.
- Five levels of difficulty across providers, for the opt-in features. A
  result counts only when something checked it.

**If you upgrade from 3.1.0:**

- Your bots keep the MCP servers they could reach.
- A run started by a webhook works with less: no commands, web, connected apps
  or bot memory, and it writes no files. It reads what came in, follows your
  instruction and reports in a conversation of its own.
- Routines that are on stay on. Those a bot had turned on are listed once for
  you to look at.
- If you use the opt-in features, the model tiers are replaced by five levels.
  Look at them once under **Settings, Model routing**.

## 3.1.0

- Delegated work is reviewed by its risk, and every result says how it was
  checked.
- Hattera merges a lead's finished pieces itself.
- Your standing rules are kept word for word and reach workers and reviewers.
- Memory: a changed fact replaces the old one, facts of a project stay with
  it, plans and deadlines are found before their day, and credentials are
  never saved.

## 3.0.0

- A revised chat screen, with model and mode next to the composer.
- A Library for shared files.
- A Changes tab to review and undo what a turn changed.
- Readiness and sign-in are checked for each model.

## 2.1.0

### Model routing and the factory

- Importing a team now asks once before it changes anything. The package
  says which roles its bots play, which skills to turn on and where their
  working folders go; one "Apply all" sets them together, and "Skip" keeps
  the team as it was added.
- Writing code is handed only to engines that can enforce the writer's
  limits on every call.
- Readiness and sign-in are decided per model, not per engine, so one
  signed-out model no longer hides the rest of its engine.
- Models join the routing pool by rule. A model with an unknown price gets
  no tier until one is known.
- Work is routed by how hard the brief is, with a ladder to a stronger
  model when a step needs it.
- The lead sees a short, capped list of models with their facts, not their
  names.
- New tests cover routing across providers, on fakes by default and live
  when asked.

### Sign-in

- The browser you start Hattera from is signed in through a one-time link,
  so it can raise approval levels while bots are working.
- `hattera open` opens a signed-in browser on a running server.
- When raising a level is refused, the message names the bots that are
  working and says how to sign this browser in.
- A new pairing code can no longer be made from an unsigned request while
  bots are working.

### The chat screen

- The header holds only the bot. Mode, model and context sit as chips by
  the message box, which has its own row and grows with what you type.
- Tool steps read as quiet event lines; failed steps and stopped turns are
  marked plainly.
- A calmer look, with an accent colour per mode.
- A right-hand panel with Details, Library, Computer and Changes tabs.
- Files a conversation shares are kept as copies, so their links keep
  opening; the Library lists them and previews them inline.
- The Changes tab lists what each turn changed in a project folder, shows
  the diff and can undo a turn's changes.
- Many smaller fixes to editing, retrying, scrolling, focus, tables,
  footnotes and search results.
