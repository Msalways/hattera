# CI triage, December 2026: UI vitest (src/ and shared/)

Main at `2e5ce4ad` (release 1.1.1). CI run 47248897057 failed every vitest
shard. This note covers the failures under `src/` and `shared/`; `server/`,
`companion/`, `scripts/`, `evals/` and the non-vitest jobs are triaged
separately.

## How the list was built

- The failed-job log of run 47248897057, per OS. `vitest (ubuntu-latest,
  shard 3/4)` was cancelled, so four files show only macOS and Windows
  failures there (ChatGptPlanSignIn, EnginesSettings, Sidebar.header,
  TaskPicker). All four fail the same way on macOS locally and none of them
  depends on the OS: they fail on every OS.
- Each failing file re-run alone on macOS (`pnpm vitest run <file>`), then
  traced to the commit that changed the behaviour.

No failure here is OS specific, and none is flaky: each one fails the same
way every time, alone or in the suite.

## Cause classes

| Class | Meaning |
| --- | --- |
| Stale test | The product changed on purpose and the test was not updated. Evidence is the commit that made the change. |
| Rebrand collateral | The Hattera rebrand (`3e7fe970`) rewrote old names inside tests or fixtures and broke what the test means. |
| Product bug | The product is wrong; the test is right. |
| Locale data | A translation the test requires was removed or is missing. |
| Fixture incomplete | A test's stand-in state lacks a field the real state always has. |

## Failures

| File > test | OS | Class | Cause and evidence | Fix |
| --- | --- | --- | --- | --- |
| `src/locales/vocabulary.test.ts` (5 tests: English copy, translations, hard-coded strings, public docs, the check's own examples) | all | Rebrand collateral | The rebrand turned both the retired `OpenMausBot Cloud` and the current `MausBot Cloud` into `Hattera Cloud`, so the current name became a retired word: every use of "Hattera Cloud" in en.json, 10 locales, source and docs is flagged (`de: pro.fromPrice` and 287 more). | Retire `OpenMausBot Cloud` again; the check's own bad-example list says it. |
| `src/components/ProIntroduction.test.ts` > for someone who may buy | all | Rebrand collateral, then stale test | The `gone` list holds `Hattera Cloud` (was `OpenMausBot Cloud`), and the card must also show `Hattera Cloud`. Once that is right, "Compare plans" opens `PRICING_URL`, which `3e7fe970` moved from openmausbot.com/pricing to the repository. | `gone` names `OpenMausBot Cloud`; the expected URL is the current `PRICING_URL` with its source tag. |
| `src/components/TaskPicker.test.ts` > filterTasks > matches titles case-insensitively | all | Rebrand collateral | The title became "Hattera Update", the query stayed `openmaus`. | Query `hattera`. |
| `shared/package-format.test.ts` > legacy-team.v1.json / legacy-botmrr.v1.md match manifest.json | all | Rebrand collateral | The rebrand changed `author.name` and a sentence inside the two *legacy* fixtures, files that stand for what older OpenMausBot versions wrote. The canonical hash in `manifest.json` stayed. | Restore both fixtures to their pre-rebrand bytes; the hashes match again. |
| `src/components/SidebarProfileMenu.test.ts` > outward links (2) | all | Stale test | `3e7fe970` points Help to `Msalways/hattera/tree/main/docs` and Feedback to the repository's issues instead of the upstream repo and Discord. | Pin the new targets; drop the comments in `app-links.ts` that still describe Discord and openmausbot.com. |
| `src/locales/words.test.ts` > English copy says Organization and installation | all | Product bug | Two new strings say "workspace", a retired word: `execution.shareScope` (from `3e7fe970`, a bot's folder) and `capability.browser.workspaceOff.reason` (from `160a0cdf`, this installation). English only; no translation exists yet. | "its configured folder" and "for this whole installation", as `settings.experimental.browserOn` says. |
| `src/components/SettingsModal.appearance.test.ts` > groups skins … / uses English fallback … | all | Stale test | RC-3 (`e30e4f88`, audit copy) removed "like Grok Bot" from `settings.pinnedCircles.subtitle`. | Expect the new English sentence. |
| `src/components/SettingsModal.appearance.test.ts` > renders Appearance and its controls in Japanese | all | Locale data | The same RC-3 change deleted the now-stale ja and zh-TW translations of `settings.pinnedCircles.subtitle`; the test requires Japanese for every Appearance string. | New ja and zh-TW translations of the new sentence, accepted with `generate-locale.mjs --accept`. |
| `src/components/ToolActivity.test.ts` > shows a duration only when one was measured | all | Stale test | RC-3 rework `1f8c3fdd` ("one elapsed formatter") made tool durations read "2 sec", not "2s". | Expect "· 2 sec" and never "0 sec". |
| `src/components/ComputerPanel.simple.test.ts` > keeps showing the pinned private folder | all | Stale test | RC-3 `e30e4f88` middle-truncates the working folder (`~/…/task-workspaces/scout/thread-scout`) and keeps the full path in the title, an aria-label and a copy button. | Expect the truncated text and the full-path label. |
| `src/lib/glass-surface.test.ts` > lives outside every skin block | all | Stale test | `f75c9738` added the Hattera skin; the test counted 9 skin blocks. | Compare the blocks with `SKIN_IDS` (stricter than a count). |
| `src/lib/glass-surface.test.ts` > sits in a safe area … | all | Stale test | RC-6 `4756ec89` ("opaque Settings surface") made Settings `glass-surface glass-opaque glass-popup`. | Expect `glass-opaque` for Settings only. |
| `src/components/Sidebar.header.test.ts` > browser build's placeholder lights | all | Stale test | `f75c9738` replaced the browser build's fake traffic lights with the brand mark and name. | Check the brand mark keeps the same spacing. |
| `src/components/EnginesSettings.test.ts` > setup cards (2), Claude accounts (1) | all | Stale test | `3e7fe970` removed the per-provider "Add Claude account" / "Add ChatGPT account" / "Add Google account" entries for one "Add another account" (`ProviderProfiles`), shown where the server reports `accountProfile.canAdd`. | Give fixtures an `accountProfile`; expect one entry inside each card, none when read only or when the server says no. |
| `src/components/EnginesSettings.test.ts` > offers Qwen's own account setup | all | Stale test | `87ea53f8` gives Qwen, an installed runtime that needs a model route, the built-in model form instead of a terminal "Sign in to Qwen". | Expect the form. |
| `src/components/GrokSignIn.interaction.test.ts` (3) | all | Stale test | The test reads React state by `useState` order; `f75c9738` added a sign-in method state before the flow. The first test reads the wrong slot, and its unused mocked responses leak into the next two. | Read the flow's slot by name (`AUTH = 1`). |
| `src/components/ChatGptPlanSignIn.interaction.test.ts` (2) | all | Stale test | Same state order; and `f75c9738` added the pasted-callback form, whose button comes before Cancel, so "click the first button" no longer cancels. The second failure is the first one's leftover mocked response. | Press Cancel by name; read the flow's slot. |
| `src/components/ChatView.controls.test.ts` (23) and `ChatView.cancelled-turn.test.ts` (4) | all | Fixture incomplete | RC-3 `e30e4f88` added `NextRequestStrip`, which reads `instance.models.options`. `models` is required on `InstanceInfo` and the server always sends it, but the tests' stand-in instance (cast `as InstanceInfo`) has none, so ChatView throws and renders nothing. | Give the stand-in instance `models`. |
| `src/components/ChatView.controls.test.ts` > keeps the selected thread's model in the header | all | Stale test | Hidden behind the crash above. RC-1 `5c9c9c7c` keeps the approval level changeable while a bot works and passes `busy`, not `disabled`. | Expect `busy: false`. |
| `src/components/SettingsModal.cloudPlan.test.ts` (2, Simple) | all | Fixture incomplete | `3e7fe970` added Usage to Simple's Account page; `UsageSection` reads `state.bots`, which the stand-in store lacks. | Add `bots: []`. |

## Counts

| Class | Tests |
| --- | --- |
| Rebrand collateral | 9 |
| Stale test | 18 (and 1 more hidden behind a fixture crash, counted below) |
| Fixture incomplete | 29 |
| Product bug | 1 (2 strings) |
| Locale data | 1 |
| Environment dependency | 0 |
| Flaky | 0 |
| Total | 58 distinct tests in 17 files |

## Open product questions (not test failures)

- `PRICING_URL` is `https://github.com/Msalways/hattera#project-status`, and
  README has no "Project status" heading, so "Compare plans" lands at the top
  of the README. Where should it go?
- `AddClaudeAccount` and `AddProviderAccount` are no longer rendered anywhere
  since `3e7fe970` (only a test still uses `AddProviderAccount`).
