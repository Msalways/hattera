// Which model an entry is, on the real spine with two accounts (rule 13a): a
// short name and its exact id are one entry; a program's own choice is listed
// nowhere once its model is known, every stored choice of it becomes that
// model, and what runs stays the same. The case of the owner's install: the
// one model ever taken in was the own choice, and its runs reported another
// model than the listing said. No server.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ModelSelection } from "../contracts.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import { selectDefaultModelSelection } from "../default-model-selection.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { openHdb } from "../hdb/open.ts";
import { knownBy, OPUS, option, OWN, testAccount } from "../testing/named-accounts.ts";
import { LEVELS, type PoolResponse } from "../../shared/routing.ts";
import { deliveredNotices } from "../workspaces/notices.ts";
import { createRoutingRunsRoutes } from "../routes/routing-runs.ts";
import { whyThisModel } from "../why-model.ts";
import type { RunsResponse } from "../../shared/routing.ts";
import { runCardOf } from "./room-thread-runs.ts";
import { createChatReports, type Report } from "./chat-reports.ts";
import { outsideChoices, type ModelSettings } from "./own-choice.ts";
import type { RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { entryOf, whyNotUsable } from "./usable.ts";

afterEach(() => stopRoutingSpine());

const GROK = testAccount("grok", ["grok-4.7"]);
const claude = (...models: Parameters<typeof testAccount>[1]) => testAccount("claude", models, { starts: "default" });
const FULL = claude(OWN, OPUS, "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-5-5");
const pick = (instanceId: string, model: string): ModelSelection => ({ instanceId, model });

interface Bot { id: string; modelSelection: ModelSelection; fallback?: ModelSelection[]; tasks: { threadId: string; modelSelection?: ModelSelection }[] }

function start(options: { dataDir?: string; bots?: Bot[]; settings?: ModelSettings; engines?: SelectableInstance[]; chatReports?: () => readonly Report[]; keepOwn?: boolean } = {}) {
  const world = { engines: options.engines ?? [FULL, GROK], bots: options.bots ?? [], settings: { ...options.settings } as ModelSettings };
  const { identify, identifyRun, facts } = knownBy(() => world.engines);
  const spine = startRoutingSpine({
    dataDir: options.dataDir ?? mkdtempSync(join(tmpdir(), "omb-names-")), appVersion: "9.9.9", identifyName: identify, identifyRun, modelFacts: facts,
    accountName: (instanceId) => `My ${instanceId}`, ...(options.chatReports ? { chatReports: options.chatReports } : {}),
    modelChoices: outsideChoices({
      store: {
        bots: world.bots,
        replaceModel(account, from, to) {
          const swap = (choice: ModelSelection | undefined, whose: Parameters<typeof to>[0]) => { if (choice?.instanceId === account && choice.model === from) choice.model = to(whose) ?? from; };
          for (const bot of world.bots) {
            swap(bot.modelSelection, { botId: bot.id });
            for (const backup of bot.fallback ?? []) swap(backup, {});
            for (const task of bot.tasks) swap(task.modelSelection, { botId: bot.id, threadId: task.threadId });
          }
          return true;
        },
      },
      settings: () => world.settings, save: (saved) => Object.assign(world.settings, saved), change: (_origin, apply) => apply(),
    }),
  });
  spine.outbox.handle("notify_owner", () => {});
  // As at the upgrade: what the bots were set to counts as the yes (spine.ts).
  if (options.keepOwn) spine.pool.keepOwnModels(() => world.bots.map((bot) => bot.modelSelection));
  const list = (engines = world.engines): PoolResponse => { spine.pool.sync(engines); return spine.pool.list(engines); };
  return { spine, world, list };
}
/** A finished run that asked for one name and, by its engine, ran a model. */
function ran(spine: RoutingSpine, instanceId: string, asked: string, reported: string | null, botId = "worker"): void {
  const run = spine.runs.create({ kind: "delegation", requested: pick(instanceId, asked), selectionSource: "owner_override", botId });
  spine.runs.transition(run.id, "running");
  if (reported) spine.runs.recordActual(run.id, { actualModel: reported, actualSource: "engine_reported" });
  spine.runs.transition(run.id, "succeeded");
}
/** Past this instant, so that what follows is newer. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const names = (pool: PoolResponse) => pool.entries.map((entry) => `${entry.instanceId}/${entry.model}`);
const shown = (pool: PoolResponse, model: string) => pool.entries.find((entry) => entry.model === model)?.shownAs;
const inLevels = (pool: Pick<PoolResponse, "groups">) => LEVELS.flatMap((level) => pool.groups[level].map((key) => `${level} ${key.instanceId}/${key.model}`));
const drafted = (pool: PoolResponse) => inLevels(pool.draft!);
const notices = (spine: RoutingSpine) => deliveredNotices(spine.hdb.db, 0).map(({ notice }) => notice.message);

describe("one entry for each model", () => {
  it("a short name and the exact id of its model are listed once, by the exact id, and a choice of the short name keeps working", () => {
    const { list } = start();
    const pool = list();
    expect(names(pool)).toEqual(["claude/claude-opus-5-6", "claude/claude-fable-5-2", "claude/claude-haiku-5-5", "grok/grok-4.7"]);
    expect(pool.entries[0]).toMatchObject({ alsoAs: ["opus"], shownAs: { name: "Claude Opus 5.6", exactId: "claude-opus-5-6", from: "identity", disagrees: false } });
    expect(shown(pool, "grok-4.7")).toEqual({ name: "Grok 4.7", exactId: "grok-4.7", from: "identity", disagrees: false });
    expect(entryOf(pool, pick("claude", "opus"))?.model).toBe("claude-opus-5-6");
    expect(whyNotUsable(entryOf(pool, pick("claude", "opus")))).toBeNull();
  });

  it("a short name on its own is one entry under its real name, a longer context is an entry of its own, and both follow the short name on", () => {
    const long = option("claude", "opus[1m]", { resolvesTo: "claude-opus-5-6[1m]", withoutMode: "claude-opus-5-6" });
    const { list } = start({ engines: [claude(OWN, OPUS, long), GROK] });
    const pool = list();
    expect(names(pool)).toEqual(["claude/opus", "claude/opus[1m]", "grok/grok-4.7"]);
    expect([shown(pool, "opus")!.name, shown(pool, "opus[1m]")!.name]).toEqual(["Claude Opus 5.6", "Claude Opus 5.6 [1m]"]);
    // The program moves the name to another model: it is that one's entry now.
    const moved = list([claude(OWN, { ...OPUS, resolvesTo: "claude-opus-5-5" }, "claude-opus-5-5", "claude-opus-5-6"), GROK]);
    expect(moved.entries.find((entry) => entry.model === "claude-opus-5-5")).toMatchObject({ alsoAs: ["opus"] });
  });

  it("what the last finished run reported comes first; where the listing names another model, the entry says so", () => {
    const { spine, list } = start({ engines: [claude(OWN, OPUS), GROK] });
    list();
    ran(spine, "claude", "opus", "claude-opus-5-6");
    ran(spine, "grok", "grok-4.7", "grok-4.7");
    expect(shown(list(), "opus")).toEqual({ name: "Claude Opus 5.6", exactId: "claude-opus-5-6", from: "run", disagrees: false });
    ran(spine, "claude", "opus", "claude-opus-5-5");
    expect(shown(list(), "opus")).toEqual({ name: "Claude Opus 5.5", exactId: "claude-opus-5-5", from: "run", disagrees: true });
    expect(shown(list(), "grok-4.7")).toMatchObject({ from: "run", disagrees: false });
  });

  it("a removal is of the model: no name of it comes back, at the next refresh, as a new name or through the program's own choice", () => {
    const M = option("claude", "m", { resolvesTo: "mid" });
    const engines = [claude("mid", M, "big"), GROK];
    const { spine, list } = start({ engines });
    spine.pool.patch({ groups: list().draft!.groups }, engines);
    spine.pool.patch({ groups: { ...list().groups, normal: [{ ...pick("claude", "mid"), variant: "" }, { ...pick("grok", "grok-4.7"), variant: "" }] } }, engines);
    spine.pool.patch({ entries: [{ ...pick("claude", "mid"), status: "removed_by_owner" }] }, engines);
    for (const next of [engines, engines, [claude(M, "big"), GROK], [claude("mid", M, option("claude", "m-latest", { resolvesTo: "mid" }), "big"), GROK]]) {
      const pool = list(next);
      expect(inLevels(pool)).toEqual(["normal grok/grok-4.7"]);
      expect(pool.entries.find((entry) => entry.model === "mid")).toMatchObject({ whyNot: "removed" });
      expect(names(pool)).not.toContain("claude/m");
      expect(whyNotUsable(entryOf(pool, pick("claude", "m")))).toContain("removed");
    }
    // Hattera starts nothing on the program's own choice while that is the removed model.
    const fresh = [claude({ ...OWN, resolvesTo: "mid" }, "mid", "big"), GROK];
    spine.pool.patch({ groups: { extra_hard: [], hard: [], normal: [], easy: [], very_easy: [] } }, engines);
    expect(inLevels(list(fresh))).toEqual(["normal grok/grok-4.7"]);
    // Restored, it is there again under all its names.
    spine.pool.patch({ entries: [{ ...pick("claude", "mid"), status: "in_pool" }] }, engines);
    expect(list(engines).entries.find((entry) => entry.model === "mid")).toMatchObject({ usable: true, alsoAs: ["m", "m-latest"] });
  });

  it("a removed short name takes the exact id with it when that is listed later, but not the model the name moves to", () => {
    const { spine, list } = start({ engines: [claude(option("claude", "opus", { resolvesTo: "claude-opus-5-5" }), "claude-haiku-5-5"), GROK] });
    list();
    spine.pool.patch({ entries: [{ ...pick("claude", "opus"), status: "removed_by_owner" }] }, [GROK]);
    const both = list([claude(option("claude", "opus", { resolvesTo: "claude-opus-5-5" }), "claude-opus-5-5", "claude-haiku-5-5"), GROK]);
    expect(both.entries.filter((entry) => entry.whyNot === "removed").map((entry) => entry.model)).toEqual(["claude-opus-5-5"]);
    const moved = list([claude(OPUS, "claude-opus-5-6", "claude-opus-5-5", "claude-haiku-5-5"), GROK]);
    expect(moved.entries.filter((entry) => entry.whyNot === "removed").map((entry) => entry.model)).toEqual(["claude-opus-5-5"]);
    expect(moved.entries.find((entry) => entry.model === "claude-opus-5-6")).toMatchObject({ usable: true, alsoAs: ["opus"] });
  });

  it("while the list lacks only the exact id, its short name holds its place and its work, and nothing is new", () => {
    const full = [claude(OPUS, "claude-opus-5-6", "claude-haiku-5-5"), GROK];
    const { spine, list } = start({ engines: full });
    spine.pool.patch({ groups: list().draft!.groups }, full);
    const before = list();
    expect(inLevels(before)).toEqual(["hard claude/claude-opus-5-6", "normal claude/claude-haiku-5-5", "normal grok/grok-4.7"]);
    const half = list([claude(OPUS, "claude-haiku-5-5"), GROK]);
    expect(inLevels(half)).toEqual(["hard claude/opus", "normal claude/claude-haiku-5-5", "normal grok/grok-4.7"]);
    expect(half.entries.find((entry) => entry.model === "opus")).toMatchObject({ usable: true, placedBy: "hattera", isNew: false, alsoAs: ["claude-opus-5-6"] });
    expect(half.levelChanges).toEqual([]);
    const back = list(full);
    expect([back.groups, back.levelChanges]).toEqual([before.groups, []]);
  });
});

describe("a program's own choice", () => {
  it("is in no list, draft, level or new bot, and new choices start on the model it stands for", () => {
    const { spine, list } = start();
    const pool = list();
    expect(JSON.stringify([pool, spine.pool.draft([FULL, GROK])])).not.toContain("\"default\"");
    // Normal work until the owner saved levels: each account's own default, by its real name.
    expect(inLevels(pool)).toEqual(["normal claude/claude-opus-5-6", "normal grok/grok-4.7"]);
    expect(selectDefaultModelSelection([FULL], undefined, { pool: spine.pool })).toEqual(pick("claude", "claude-opus-5-6"));
    expect(selectDefaultModelSelection([FULL], undefined, {})).toEqual(pick("claude", "claude-opus-5-6"));
    // By what it last ran as, where that is known.
    ran(spine, "claude", "default", "claude-fable-5-2");
    expect(inLevels(list())).toEqual(["normal claude/claude-fable-5-2", "normal grok/grok-4.7"]);
  });

  it("on a new install is what an account runs on while nobody knows which model it is, not the first it lists; after its first run, that model", () => {
    const unsaid = claude({ ...OWN, resolvesTo: undefined }, "claude-fable-5-2", "claude-opus-5-6", "claude-haiku-5-5");
    const { spine, list } = start({ engines: [unsaid, GROK] });
    const pool = list();
    expect(inLevels(pool)).toEqual(["normal claude/default", "normal grok/grok-4.7"]);
    expect(pool.entries.find((entry) => entry.model === "default")).toMatchObject({ usable: true, shownAs: { name: "", exactId: null, from: null } });
    // It is in no draft, and a new choice starts on it too.
    expect(drafted(pool)).toEqual(["hard claude/claude-fable-5-2", "normal claude/claude-opus-5-6", "normal grok/grok-4.7", "easy claude/claude-haiku-5-5"]);
    expect(selectDefaultModelSelection([unsaid], undefined, { pool: spine.pool })).toEqual(pick("claude", "default"));
    ran(spine, "claude", "default", "claude-opus-5-6");
    const known = list();
    expect(inLevels(known)).toEqual(["normal claude/claude-opus-5-6", "normal grok/grok-4.7"]);
    expect(names(known)).not.toContain("claude/default");
  });

  it("once the levels are saved, an account starts on its first model there, while its program's choice is unknown", () => {
    const unsaid = claude({ ...OWN, resolvesTo: undefined }, "claude-fable-5-2", "claude-opus-5-6", "claude-haiku-5-5");
    const { spine, list } = start({ engines: [unsaid, GROK] });
    spine.pool.patch({ groups: list().draft!.groups }, [unsaid, GROK]);
    const pool = list();
    expect(names(pool)).not.toContain("claude/default");
    expect(selectDefaultModelSelection([unsaid], undefined, { pool: spine.pool })).toEqual(pick("claude", "claude-opus-5-6"));
  });

  it("is the one row of a program that lists nothing else, which stays usable beside another account", () => {
    const only = testAccount("only", [{ id: "agent-default", label: "Agent default", ownChoice: true }]);
    const { spine, list } = start({ engines: [only, GROK] });
    const pool = list();
    expect(names(pool)).toEqual(["only/agent-default", "grok/grok-4.7"]);
    expect(pool.entries[0]).toMatchObject({ usable: true, shownAs: { name: "", exactId: null, from: null } });
    expect(inLevels(pool)).toEqual(["normal only/agent-default", "normal grok/grok-4.7"]);
    ran(spine, "only", "agent-default", "someone-elses-3");
    expect(shown(list(), "agent-default")).toMatchObject({ name: "someone-elses-3", from: "run" });
  });

  it("every stored choice of it becomes the model it last ran as, with one notice, and only on its own account", () => {
    const own = () => pick("claude", "default");
    const bot: Bot = { id: "b", modelSelection: own(), fallback: [own(), pick("grok", "grok-4.7")], tasks: [{ threadId: "t1", modelSelection: { ...own(), effort: "high" } }, { threadId: "t2" }] };
    const other: Bot = { id: "c", modelSelection: pick("grok", "default"), tasks: [] };
    const { spine, world, list } = start({ bots: [bot, other], settings: { workspaceDefault: own(), recoveryBackup: pick("grok", "grok-4.7") } });
    // Old programs do not say what their own choice runs.
    const silent = [claude({ ...OWN, resolvesTo: undefined }, "claude-opus-5-6", "claude-fable-5-2"), GROK];
    world.engines = silent;
    const before = list();
    spine.roles.setLead({ selection: own(), backups: [pick("claude", "claude-fable-5-2"), pick("grok", "grok-4.7")] }, { pool: before, facts: () => ({ effortLevels: null, variants: [] }) });
    spine.roomTurns.setOverride("room", "b", own(), "owner");
    spine.sessionModels.setByPerson("t9", "b", own(), "owner");
    // Not known yet: it runs as it is, and is shown as not known.
    expect(before.entries.find((entry) => entry.model === "default")).toMatchObject({ usable: true, shownAs: { name: "", from: null } });
    expect(spine.leadTurns.forTurn("chief", list(), { chiefBotIds: ["chief"] })).toMatchObject({ kind: "run", selection: own() });
    expect(bot.modelSelection.model).toBe("default");

    ran(spine, "claude", "default", "claude-fable-5-2");
    const after = list();
    const fable = pick("claude", "claude-fable-5-2");
    expect(bot).toMatchObject({ modelSelection: fable, fallback: [fable, pick("grok", "grok-4.7")], tasks: [{ modelSelection: { ...fable, effort: "high" } }, { threadId: "t2" }] });
    expect(other.modelSelection.model).toBe("default");
    expect(world.settings).toEqual({ workspaceDefault: fable, recoveryBackup: pick("grok", "grok-4.7") });
    // The backup that was the same model all along goes; no switch is told.
    expect(spine.roles.lead(after)).toMatchObject({ selection: fable, backups: [pick("grok", "grok-4.7")] });
    expect(spine.leadTurns.forTurn("chief", after, { chiefBotIds: ["chief"] })).toEqual({ kind: "run", selection: fable, notice: null });
    expect(spine.roomTurns.override("room", "b")!.selection).toEqual(fable);
    expect(spine.sessionModels.get("t9", "b")).toMatchObject({ selection: fable, source: "person" });
    expect(names(after)).not.toContain("claude/default");
    list();
    expect(notices(spine)).toEqual(["My claude was left to pick the model itself. It last ran Claude Fable 5.2, so what was set that way is set to Claude Fable 5.2 now."]);
    expect(spine.modelChanges.list().filter((change) => change.actor === "own-choice").map((change) => `${change.scope} ${change.scopeId}`)).toEqual(["lead selection", "thread b/room", "thread b/t9"]);
  });

  it("without a run, by its listing, and the notice says no more than that", () => {
    const bot: Bot = { id: "b", modelSelection: pick("claude", "default"), tasks: [] };
    const { spine, list } = start({ bots: [bot] });
    list();
    expect(bot.modelSelection).toEqual(pick("claude", "claude-opus-5-6"));
    expect(notices(spine)).toEqual(["My claude was left to pick the model itself. Its program says that is Claude Opus 5.6, so what was set that way is set to Claude Opus 5.6 now."]);
  });

  it("while a listing newer than the last run names another model, nothing becomes either; the next run settles it", async () => {
    const own = { ...OWN, resolvesTo: undefined };
    const models = ["claude-opus-5-6", "claude-fable-5-2"];
    const bot: Bot = { id: "b", modelSelection: pick("claude", "default"), tasks: [] };
    const { spine, list } = start({ bots: [bot], engines: [claude({ ...own, ownChoice: undefined }, ...models), GROK] });
    list();
    ran(spine, "claude", "default", "claude-fable-5-2", "b");
    await tick();
    // An update: the program's list now marks its own choice, and says Opus.
    const updated = [claude(OWN, ...models), GROK];
    const pool = list(updated);
    expect(bot.modelSelection.model).toBe("default");
    expect(pool.entries.find((entry) => entry.model === "default")).toMatchObject({ usable: true, shownAs: { name: "Claude Fable 5.2", disagrees: true } });
    expect(notices(spine)).toEqual([]);
    await tick();
    ran(spine, "claude", "default", "claude-opus-5-6", "b");
    list(updated);
    expect(bot.modelSelection).toEqual(pick("claude", "claude-opus-5-6"));
    expect(notices(spine)).toEqual([expect.stringContaining("It last ran Claude Opus 5.6")]);
  });

  it("each bot and conversation by what it ran as itself, the others by the account's last run; another account's runs say nothing", async () => {
    const own = () => pick("claude", "default");
    const a: Bot = { id: "a", modelSelection: own(), tasks: [{ threadId: "chat", modelSelection: own() }, { threadId: "quiet", modelSelection: own() }] };
    const b: Bot = { id: "b", modelSelection: own(), tasks: [] };
    const g: Bot = { id: "g", modelSelection: pick("grok", "default"), tasks: [] };
    const chats: Report[] = [];
    const { spine, list } = start({ bots: [a, b, g], settings: { workspaceDefault: own() }, chatReports: () => chats, engines: [claude({ ...OWN, resolvesTo: undefined }, "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-5-5"), GROK] });
    spine.sessionModels.setByPerson("t-b", "b", own(), "owner");
    chats.push({ instanceId: "claude", asked: "default", model: "claude-haiku-5-5", at: Date.now(), botId: "a", threadId: "chat" }, { instanceId: "grok", asked: "default", model: "claude-haiku-5-5", at: Date.now() + 5_000, botId: "g", threadId: "x" });
    ran(spine, "claude", "default", "claude-fable-5-2", "b");
    await tick();
    ran(spine, "claude", "default", "claude-opus-5-6", "worker");
    list();
    expect(a.modelSelection.model).toBe("claude-haiku-5-5");
    expect(a.tasks.map((task) => task.modelSelection!.model)).toEqual(["claude-haiku-5-5", "claude-opus-5-6"]);
    expect(b.modelSelection.model).toBe("claude-fable-5-2");
    expect(spine.sessionModels.get("t-b", "b")!.selection.model).toBe("claude-opus-5-6");
    expect(g.modelSelection.model).toBe("default");
    expect(notices(spine)).toHaveLength(3);
  });

  it("an install that only ever chatted settles by what its chats reported", () => {
    const bot: Bot = { id: "b", modelSelection: pick("claude", "default"), tasks: [] };
    const rows = [
      { at: "2026-12-01T10:00:00.000Z", botId: "b", threadId: "t", instanceId: "claude", model: "default", actualModel: "claude-opus-5-6", actualSource: "engine_reported" as const },
      { at: "2026-12-02T10:00:00.000Z", botId: "b", threadId: "t", instanceId: "claude", model: "default", actualModel: "claude-fable-5-2", actualSource: "engine_reported" as const },
      // Only repeats what was asked; and a run's row, which its run covers.
      { at: "2026-12-03T10:00:00.000Z", botId: "b", threadId: "t", instanceId: "claude", model: "default", actualModel: "default", actualSource: "unknown" as const },
      { at: "2026-12-04T10:00:00.000Z", botId: "b", threadId: "t", instanceId: "claude", model: "default", actualModel: "claude-haiku-5-5", actualSource: "engine_reported" as const, runId: "r" },
    ];
    const reports = createChatReports(() => rows);
    const { spine, list } = start({ bots: [bot], chatReports: reports.all, engines: [claude({ ...OWN, resolvesTo: undefined }, "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-5-5"), GROK] });
    expect(spine.runs.list({})).toEqual([]);
    list();
    expect(bot.modelSelection).toEqual(pick("claude", "claude-fable-5-2"));
    reports.note({ ...rows[0]!, at: "2026-12-05T10:00:00.000Z" });
    expect(reports.all()).toMatchObject([{ model: "claude-opus-5-6" }]);
  });

  it("on an account that charges per use takes the whole yes a bot's own model had, for each model it becomes, and none for the rest", () => {
    const paid: SelectableInstance = { ...claude({ ...OWN, resolvesTo: undefined }, "claude-opus-5-6", "claude-fable-5-2", "claude-haiku-5-5"), snapshot: { state: "available", authenticated: true, billing: "metered" } };
    const a: Bot = { id: "a", modelSelection: pick("claude", "default"), tasks: [] };
    const b: Bot = { id: "b", modelSelection: pick("claude", "default"), tasks: [] };
    const { spine, list } = start({ bots: [a, b], engines: [paid, GROK], keepOwn: true });
    list();
    const may = (model: string) => !spine.pool.waitsForYes(paid, model);
    expect(may("default")).toBe(true);
    ran(spine, "claude", "default", "claude-fable-5-2", "a");
    ran(spine, "claude", "default", "claude-opus-5-6", "b");
    list();
    expect([a, b].map((bot) => bot.modelSelection.model)).toEqual(["claude-fable-5-2", "claude-opus-5-6"]);
    expect(["claude-fable-5-2", "claude-opus-5-6", "claude-haiku-5-5"].map(may)).toEqual([true, true, false]);
    // One of them removed and restored has no yes of its own any more, and gets none back.
    spine.pool.patch({ entries: [{ ...pick("claude", "claude-fable-5-2"), status: "removed_by_owner" }] }, [paid, GROK]);
    list();
    spine.pool.patch({ entries: [{ ...pick("claude", "claude-fable-5-2"), status: "in_pool" }] }, [paid, GROK]);
    list();
    expect(["claude-fable-5-2", "claude-opus-5-6"].map(may)).toEqual([false, true]);
  });

  it("whose last model the account does not list stays as it is, under that model's name: never another model", () => {
    const bot: Bot = { id: "b", modelSelection: pick("claude", "default"), tasks: [] };
    const { spine, list } = start({ bots: [bot], engines: [claude(OWN, "claude-opus-5-6"), GROK] });
    ran(spine, "claude", "default", "claude-fable-5-2");
    const pool = list();
    expect(bot.modelSelection.model).toBe("default");
    expect(pool.entries.find((entry) => entry.model === "default")).toMatchObject({ usable: true, shownAs: { name: "Claude Fable 5.2", from: "run", disagrees: true } });
    expect(notices(spine)).toEqual([]);
  });
});

describe("a run that asked for a program's own choice", () => {
  it("is shown by the model its engine reported, on every view and also when it is an old one; what was asked stays recorded", async () => {
    const dataDir = upgraded({ "claude/default": "in_pool", "grok/grok-4.7": "in_pool" }, [["default", "claude-fable-5-2"], ["default", "claude-opus-5-6"]], { "claude/default": "premium" });
    const { spine, list } = start({ dataDir });
    list();
    // Runs made in the same millisecond have no order of their own.
    ran(spine, "claude", "default", null);
    await tick();
    ran(spine, "claude", "opus", "claude-fable-5-2");
    await tick();
    ran(spine, "grok", "grok-4.7", "grok-4.7");
    const [first, second, silent, short, other] = spine.runs.list({});
    expect([first, second].map((run) => run!.requested.model)).toEqual(["default", "default"]);
    const route = createRoutingRunsRoutes({ spine: () => spine, usage: () => [], fromBot: () => false, cancel: () => null, acceptReview: () => null });
    let body!: RunsResponse;
    await route({ req: { headers: {} }, res: { setHeader: () => undefined }, url: new URL("http://localhost/api/routing/runs"), path: "/api/routing/runs", method: "GET", auth: { scopes: ["admin"] }, json: (_res: unknown, _status: number, value: RunsResponse) => { body = value; } } as never);
    const byId = new Map(body.runs.map((run) => [run.id, [run.requested.model, run.actualModel]]));
    // Each its own model; one that reported none, and a name that is no own choice, as they were asked.
    expect([first, second, silent, short, other].map((run) => byId.get(run!.id))).toEqual([["claude-fable-5-2", "claude-fable-5-2"], ["claude-opus-5-6", "claude-opus-5-6"], ["default", null], ["opus", "claude-fable-5-2"], ["grok-4.7", "grok-4.7"]]);
    expect(runCardOf(first!, "report", null, null, spine.pool.isOwnChoice)).toMatchObject({ requested: pick("claude", "claude-fable-5-2"), actualModel: "claude-fable-5-2" });
    const why = (sessionModel: string | null) => whyThisModel({ threadId: "t", botId: "b", botModel: pick("claude", "default"), run: null, thread: null, decision: () => null, sessionModel, usage: undefined, cost: () => null, isOwnChoice: spine.pool.isOwnChoice });
    expect(why("claude-fable-5-2")).toMatchObject({ requested: pick("claude", "claude-fable-5-2"), actual: "claude-fable-5-2", differs: false });
    expect(why(null)).toMatchObject({ requested: pick("claude", "default"), actual: null, differs: false });
  });
});

/** 3.1.0's tables, with what the owner had taken in and the runs so far. */
function upgraded(taken: Record<string, "in_pool" | "offered" | "removed_by_owner">, runs: [asked: string, reported: string][], byHand: Record<string, string> = {}): string {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-names-"));
  const old = openHdb({ dataDir, appVersion: "3.1.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 100) });
  const add = old.db.prepare("INSERT INTO pool_entries (instance_id, model, variant, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at) VALUES (?, ?, '', 'standard', 'suggested', 'price', ?, 'host', ?, 'seed', 1)");
  Object.entries(taken).forEach(([name, status], index) => add.run(...(name.split("/") as [string, string]), status, index + 1));
  for (const [name, tier] of Object.entries(byHand)) old.db.prepare("UPDATE pool_entries SET tier = ?, tier_source = 'owner', tier_basis = 'owner' WHERE instance_id = ? AND model = ?").run(tier, ...(name.split("/") as [string, string]));
  const boot = old.bootId;
  runs.forEach(([asked, reported], index) => old.db.prepare(`INSERT INTO runs (id, root_run_id, kind, principal_id, place_id, requested_json, selection_source, actual_model, actual_source, status, boot_id, created_at, updated_at)
    VALUES (?, ?, 'delegation', 'local-owner', 'host', ?, 'bot_default', ?, 'engine_reported', 'succeeded', ?, ?, ?)`).run(`r${index}`, `r${index}`, JSON.stringify(pick("claude", asked)), reported, boot, index + 1, index + 1));
  old.close();
  return dataDir;
}

describe("an install from before levels", () => {

  it("whose only model taken in was the program's own choice runs on, in the same level, on the model it ran all along", async () => {
    const dataDir = upgraded({ "claude/default": "in_pool", "claude/opus": "offered", "claude/claude-opus-5-6": "offered", "claude/claude-fable-5-2": "offered", "claude/claude-haiku-5-5": "offered", "grok/grok-4.7": "offered" },
      [["default", "claude-opus-5-6"], ["default", "claude-fable-5-2"]]);
    const { spine, list } = start({ dataDir });
    // The listing says another model than those runs, and may be the newer of the two: it runs on as it is, by the name of what it ran.
    const first = list();
    expect(inLevels(first)).toEqual(["normal claude/default"]);
    expect(first.entries.find((entry) => entry.model === "default")).toMatchObject({ usable: true, shownAs: { name: "Claude Fable 5.2", disagrees: true } });
    expect(notices(spine)).toEqual([]);
    await tick();
    ran(spine, "claude", "default", "claude-fable-5-2");
    const pool = list();
    expect(inLevels(pool)).toEqual(["normal claude/claude-fable-5-2"]);
    expect(pool.entries.find((entry) => entry.model === "claude-fable-5-2")).toMatchObject({ status: "in_pool", usable: true, placedBy: "hattera", shownAs: { name: "Claude Fable 5.2" } });
    expect(names(pool)).not.toContain("claude/default");
    // The draft is the one a new install gets; work stays where it was until it is accepted.
    expect(pool.groupsBy).toBe("hattera");
    expect(drafted(pool)).toEqual(["hard claude/claude-fable-5-2", "normal claude/claude-opus-5-6", "normal grok/grok-4.7", "easy claude/claude-haiku-5-5"]);
    expect(pool.draft!.notPlaced).toEqual([]);
    expect(spine.pool.draft([FULL, GROK]).draft).toEqual(pool.draft);
    expect(notices(spine)).toHaveLength(1);
    expect(inLevels(list())).toEqual(["normal claude/claude-fable-5-2"]);
    spine.pool.patch({ groups: pool.draft!.groups, version: pool.version }, [FULL, GROK]);
    const accepted = list();
    expect([accepted.groupsBy, accepted.draft, inLevels(accepted)]).toEqual(["owner", null, drafted(pool)]);
    expect(new Set(accepted.entries.map((entry) => entry.placedBy))).toEqual(new Set(["hattera"]));
  });

  it("with tiers the owner gave by hand keeps those levels in the draft, and only those; a rule's or a price's tier says nothing", () => {
    const dataDir = upgraded({ "claude/claude-opus-5-6": "in_pool", "claude/claude-haiku-5-5": "in_pool", "claude/claude-fable-5-2": "removed_by_owner", "claude/mystery": "in_pool", "grok/grok-4.7": "in_pool", "grok/grok-4.6": "offered" }, [],
      { "claude/claude-haiku-5-5": "premium", "grok/grok-4.6": "economy" });
    const { list } = start({ dataDir, engines: [claude(OWN, "claude-opus-5-6", "claude-haiku-5-5", "claude-fable-5-2", "mystery"), testAccount("grok", ["grok-4.7", "grok-4.6"])] });
    const pool = list();
    // Nobody can tell the size of the one the list does not have: it keeps the level it works in.
    expect(drafted(pool)).toEqual(["hard claude/claude-opus-5-6", "hard claude/claude-haiku-5-5", "normal claude/mystery", "normal grok/grok-4.7", "easy grok/grok-4.6"]);
    expect(inLevels(pool)).toEqual(["hard claude/claude-haiku-5-5", "normal claude/claude-opus-5-6", "normal claude/mystery", "normal grok/grok-4.7"]);
    // Split from its newer version by the owner's own tier.
    expect(pool.entries.find((entry) => entry.model === "grok-4.6")!.olderThan).toBeNull();
  });

  it("on an account that charges per use takes its yes along, for that model alone and not for the account", async () => {
    const dataDir = upgraded({ "claude/default": "in_pool", "claude/claude-fable-5-2": "offered", "claude/claude-opus-5-6": "offered", "grok/grok-4.7": "in_pool" }, [["default", "claude-fable-5-2"]]);
    const paid: SelectableInstance = { ...claude(OWN, "claude-opus-5-6", "claude-fable-5-2"), snapshot: { state: "available", authenticated: true, billing: "metered" } };
    const { spine, list } = start({ dataDir, engines: [paid, GROK] });
    list();
    await tick();
    ran(spine, "claude", "default", "claude-fable-5-2");
    const waits = (pool: PoolResponse) => pool.entries.filter((entry) => entry.whyNot === "needs-yes").map((entry) => entry.model);
    const pool = list();
    expect([inLevels(pool), waits(pool)]).toEqual([["normal claude/claude-fable-5-2", "normal grok/grok-4.7"], ["claude-opus-5-6"]]);
    // A run queued before the upgrade still asks for the own choice.
    expect(["default", "claude-fable-5-2", "claude-opus-5-6"].map((model) => spine.pool.waitsForYes(paid, model))).toEqual([false, false, true]);
    // Taken back, it does not return with the next sync.
    spine.pool.patch({ accountYes: { instanceId: "claude", yes: false } }, [paid, GROK]);
    expect(waits(list()).sort()).toEqual(["claude-fable-5-2", "claude-opus-5-6"]);
    expect(spine.pool.waitsForYes(paid, "default")).toBe(true);
  });

  it("where the owner had removed that model by its exact id keeps running on the own choice, named; restoring the model settles it", async () => {
    const dataDir = upgraded({ "claude/default": "in_pool", "claude/claude-fable-5-2": "removed_by_owner", "grok/grok-4.7": "in_pool" }, [["default", "claude-fable-5-2"]]);
    const { spine, list } = start({ dataDir, engines: [claude(OWN, "claude-opus-5-6", "claude-fable-5-2"), GROK] });
    list();
    await tick();
    ran(spine, "claude", "default", "claude-fable-5-2");
    expect(inLevels(list())).toEqual(["normal claude/default", "normal grok/grok-4.7"]);
    expect(list().entries.find((entry) => entry.model === "default")).toMatchObject({ usable: true, shownAs: { name: "Claude Fable 5.2" } });
    spine.pool.patch({ entries: [{ ...pick("claude", "claude-fable-5-2"), status: "in_pool" }] });
    expect(inLevels(list())).toEqual(["normal claude/claude-fable-5-2", "normal grok/grok-4.7"]);
  });
});
