# Changelog

Published builds and their full notes are on the
[Hattera releases page](https://github.com/Msalways/hattera/releases). This
file summarises each release in plain words.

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
