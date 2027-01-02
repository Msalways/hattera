// The Models screen: which model chats start on, the question about money for
// an account that needs it, and the setup: one group per level of difficulty,
// each with models from any providers side by side (model-groups/ModelGroups.tsx).
// Nothing has to be set up. Until the owner saves, the groups are Hattera's
// draft: one button accepts it, and the first change does the same. Every
// change is saved at once and can be undone (model-groups/use-model-saves.ts).
// Every name shown comes from the routing and engine APIs.
import { useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { firstInLine, groupsOf, placeOf, placeToReturn, selectionKey } from "@/lib/model-groups";
import { nameInWords, nameModel } from "@/lib/model-name";
import { useSettingsSpot } from "@/lib/settings-spot";
import { routingRoutes } from "../../shared/api/routing";
import { settingsSpot } from "../../shared/app-paths";
import { DEFAULT_LEVEL, LEVELS, type Level, type PoolAccount, type PoolEntry, type PoolKey, type PoolPatch, type PoolResponse, type PoolWaiting } from "../../shared/routing";
import { useAppSelector, useStoreActions, shallowEqual } from "@/state/app-store";
import { AccountQuestions, AccountsAllowed } from "./model-groups/AccountSpending";
import { LevelChanges } from "./model-groups/LevelChanges";
import { LEVEL_NAMES } from "./model-groups/level-names";
import { ModelGroups } from "./model-groups/ModelGroups";
import { useModelSaves, type Move } from "./model-groups/use-model-saves";
import { StartAgain } from "./model-groups/StartAgain";
import { WaitingModels } from "./model-groups/WaitingModels";
import { Card } from "./SettingsPrimitives";

export { selectionKey } from "@/lib/model-groups";
export { errorText } from "@/lib/routing-errors";

const withStatus = (entry: PoolKey, status: "in_pool" | "removed_by_owner"): PoolPatch => ({
  entries: [{ instanceId: entry.instanceId, model: entry.model, variant: entry.variant, status }],
});

export function ModelPoolSettings({ pool, onChange }: { pool: PoolResponse; onChange: (next: PoolResponse) => void }) {
  const { instances } = useAppSelector((store) => ({ instances: store.instances }), shallowEqual);
  const { dispatch } = useStoreActions();
  const saves = useModelSaves(pool, onChange);
  const { shown, busy, said, notSaved } = saves;
  useSettingsSpot(true);

  const accountOf = (instanceId: string) => instances.find((instance) => instance.instanceId === instanceId)?.displayName ?? instanceId;
  // From the pool on screen, not the cached one: they are the same, and a
  // change shows at once.
  const nameOf = (entry: PoolKey) => nameModel({ instances, pool }, entry).model;
  const present = pool.entries.filter((entry) => entry.whyNot !== "removed");
  const usable = new Set(present.filter((entry) => entry.usable).map(selectionKey));
  const mine = pool.groupsBy === "owner";
  // What works now. A draft decides nothing until it is accepted, so while
  // there is one this reads the groups in use, not the ones on screen.
  const chats = firstInLine(mine ? groupsOf(shown) : pool.groups, DEFAULT_LEVEL, (key) => usable.has(selectionKey(key))) ?? present.find((entry) => entry.usable) ?? null;
  const placed = LEVELS.some((group) => shown[group].length > 0);

  // A saved change can take away the button that made it: the keyboard then
  // goes to Undo, unless the person already moved on.
  const undoButton = useRef<HTMLButtonElement>(null);
  const toUndo = useRef(false);
  useLayoutEffect(() => {
    if (!toUndo.current || busy) return;
    toUndo.current = false;
    if (document.activeElement === null || document.activeElement === document.body) undoButton.current?.focus({ preventScroll: true });
  });
  const save = (body: PoolPatch, done?: { text: string; undo?: () => void }) => {
    toUndo.current = done?.undo !== undefined;
    return saves.save(body, done);
  };
  const undone = () => t("settings.routing.models.undone");

  const remove = (entry: PoolEntry) => {
    const place = placeToReturn(shown, entry);
    void save(withStatus(entry, "removed_by_owner"), {
      text: t("settings.routing.models.removedNow", { model: nameOf(entry) }),
      // Its place comes back with it, but only in groups that are the
      // owner's: bringing it back does not accept Hattera's draft.
      undo: () => void saves.save(withStatus(entry, "in_pool"), { text: undone() }).then((saved) => { if (saved && mine && place) saves.move(entry, place, undone(), true); }),
    });
  };
  const restore = (entry: PoolEntry) => void save(withStatus(entry, "in_pool"), {
    text: t("settings.routing.models.restoredNow", { model: nameOf(entry) }),
    undo: () => void saves.save(withStatus(entry, "removed_by_owner"), { text: undone() }),
  });
  const answer = (account: PoolAccount, yes: boolean) => {
    const say = (to: boolean): PoolPatch => ({ accountYes: { instanceId: account.instanceId, yes: to } });
    void save(say(yes), {
      text: t(yes ? "settings.routing.models.money.saidYes" : "settings.routing.models.money.saidNo", { account: accountOf(account.instanceId) }),
      // Taking back what was allowed model by model has no way back: a yes to
      // the whole account would allow more than there was.
      ...(yes || account.yesAt !== null ? { undo: () => void saves.save(say(!yes), { text: undone() }) } : {}),
    });
  };

  const emptyLevel = (level: Level) => {
    const heads = shown[level].map(([head]) => head);
    saves.moveAll(shown[level].flat().map((model): Move => ({ model, to: null })), [
      // Back in their order, then each older version behind its newer one,
      // from the last row up so that no row above shifts meanwhile.
      ...heads.map((model, at): Move => ({ model, to: { group: level, at } })),
      ...shown[level].map(([, ...older], at) => older.toReversed().map((model): Move => ({ model, to: { group: level, at: at + 1 } }))).reverse().flat(),
    ], t("settings.routing.models.level.emptied", { level: t(LEVEL_NAMES[level]) }));
  };
  const startAgain = (version: number) => {
    const before = groupsOf(shown);
    return save({ startFromDraft: true, version }, {
      text: t("settings.routing.models.again.done"),
      undo: () => void saves.save({ groups: before }, { text: undone() }),
    });
  };
  const setLevel = (entry: PoolKey, level: Level | null): PoolPatch => ({ entries: [{ instanceId: entry.instanceId, model: entry.model, variant: entry.variant, level }] });
  const placeWaiting = ({ key, suggestedGroup, replaces }: PoolWaiting, chosen: Level | null) => {
    const level = chosen ?? suggestedGroup;
    if (!level) return;
    // The suggestion can be an older version's place: that one then stands
    // right behind it.
    const taken = chosen === null && replaces ? placeOf(shown, replaces) : null;
    saves.move(key, taken ?? { group: level, at: shown[level].length }, t("settings.routing.models.waiting.placed", { model: nameOf(key), level: t(LEVEL_NAMES[taken?.group ?? level]) }));
  };

  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const checkSignIn = async (entry: PoolEntry) => {
    const key = selectionKey(entry);
    setChecking((current) => new Set(current).add(key));
    await saves.read(async () => (await request(routingRoutes.checkPoolAuth, { body: { instanceId: entry.instanceId, model: entry.model, variant: entry.variant } })).pool);
    setChecking((current) => new Set([...current].filter((item) => item !== key)));
  };

  const money = { pool, busy, accountName: accountOf, onAnswer: answer };
  return (
    <Card title={t("settings.routing.pool.title")}>
      <div data-models data-models-by={pool.groupsBy} className="space-y-4">
        <div id={settingsSpot.poolSetup} data-models-now className="rounded-lg data-[settings-spot]:ring-2 data-[settings-spot]:ring-accent">
          {present.length === 0 ? (
            <div data-models-empty>
              <p className="text-[13px] text-ink">{t(pool.entries.length ? "settings.routing.models.allRemoved" : "settings.routing.models.none")}</p>
              {!pool.entries.length && (
                <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })} className="ui-button ui-button-md mt-2">{t("settings.routing.models.openAccounts")}</button>
              )}
            </div>
          ) : (
            <>
              <p data-models-chats className="text-[17px] font-medium leading-snug text-ink [overflow-wrap:anywhere]">
                {chats ? t("settings.routing.models.chats", { model: nameInWords(nameModel({ instances, pool }, chats)) }) : t("settings.routing.models.nothingRuns")}
              </p>
              {!chats && <p className="mt-1 text-[13px] text-ink">{t("settings.routing.models.nothingRunsHow")}</p>}
              {!mine && (
                <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
                  <p data-models-draft className="min-w-0 flex-1 basis-64 text-[13px] leading-relaxed text-ink-secondary">{t("settings.routing.models.byHattera")}</p>
                  {placed && (
                    <button type="button" data-models-accept onClick={() => saves.accept(t("settings.routing.models.accepted"))} className="ui-button ui-button-primary shrink-0">
                      {t("settings.routing.models.accept")}
                    </button>
                  )}
                </div>
              )}
              <div className="mt-1 empty:hidden">
                <LevelChanges pool={pool} busy={busy} nameOf={nameOf} accountOf={accountOf}
                  onConfirm={(changes) => void save({ confirmChanges: changes.map((change) => change.id) }, { text: t(changes.length === 1 ? "settings.routing.models.changes.confirmedOne" : "settings.routing.models.changes.confirmed", { count: changes.length }) })}
                  onUndo={(change) => void save({ undoChange: change.id }, { text: undone() })}
                  onUndoLearned={({ roleId, level, key }) => void save({ undoLearned: { roleId, level, key } }, { text: t("settings.routing.models.learned.undone", { role: roleId, level: t(LEVEL_NAMES[level]), model: nameOf(key) }) })}
                  onMove={(change, to) => saves.move(change.key, { group: to, at: shown[to].length }, t("settings.routing.models.waiting.placed", { model: nameOf(change.key), level: t(LEVEL_NAMES[to]) }))} />
              </div>
            </>
          )}
        </div>

        <AccountQuestions {...money} />

        <WaitingModels pool={pool} busy={busy} nameOf={nameOf} accountOf={accountOf} onPlace={placeWaiting}
          onLeaveOut={({ key }) => void save(setLevel(key, null), { text: t("settings.routing.models.takenOut", { model: nameOf(key) }) })} />

        {pool.entries.length > 0 && (
          <ModelGroups pool={pool} shown={shown} busy={busy} instances={instances} nameOf={nameOf} accountOf={accountOf} onMove={saves.move} onEmpty={emptyLevel}
            onSplit={(entry, level) => void save(setLevel(entry, level), { text: t("settings.routing.models.split", { model: nameOf(entry) }) })}
            checking={checking} onCheck={(entry) => void checkSignIn(entry)}
            onVendor={(entry, vendor) => save({ entries: [{ instanceId: entry.instanceId, model: entry.model, variant: entry.variant, vendor }] })}
            onLevelText={(level, text) => save({ levelText: { [level]: text } }, { text: t("settings.routing.models.level.saved", { level: t(LEVEL_NAMES[level]) }) })}
            onKeep={(entry) => void save(withStatus(entry, "in_pool"), { text: t("settings.routing.models.kept", { model: nameOf(entry) }) })}
            onRemove={remove} onRestore={restore} />
        )}

        {/* A draft is Hattera's already: the choice is for levels the owner has. */}
        {mine && present.length > 0 && (
          <fieldset data-models-keep disabled={busy} className="space-y-1.5">
            <legend className="text-[13px] font-medium text-ink">{t("settings.routing.models.keep.title")}</legend>
            {([true, false] as const).map((places) => (
              <label key={String(places)} className="flex cursor-pointer items-start gap-2 text-[13px] text-ink">
                <input type="radio" name="models-keep" className="mt-0.5" checked={pool.keepUpToDate === places}
                  onChange={() => void save({ keepUpToDate: places }, { text: t(places ? "settings.routing.models.keep.nowOn" : "settings.routing.models.keep.nowOff") })} />
                <span>
                  {t(places ? "settings.routing.models.keep.on" : "settings.routing.models.keep.off")}
                  <span className="block text-[12px] text-ink-secondary">{t(places ? "settings.routing.models.keep.onHint" : "settings.routing.models.keep.offHint")}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {mine && present.length > 0 && (
          <StartAgain pool={pool} groups={groupsOf(shown)} busy={busy} nameOf={(entry) => nameInWords(nameModel({ instances, pool }, entry))} onStart={startAgain} />
        )}

        <AccountsAllowed {...money} />

        {/* In reach wherever the list is scrolled. The live region is always
            there, so a screen reader hears each move. */}
        <div className={cn("sticky -bottom-3 z-10", (said || notSaved) && "rounded-lg border border-hairline/60 bg-raised px-3 py-2 shadow-lg")}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink">
            <p role="status" data-models-said className={cn("min-w-0", said && "flex-1")}>{said?.text}</p>
            {said?.undo && <button ref={undoButton} type="button" disabled={busy} onClick={said.undo} className="ui-button ui-button-sm">{t("common.undo")}</button>}
            {(said || notSaved) && <button type="button" onClick={saves.hush} aria-label={t("common.close")} title={t("common.close")} className="ui-icon-button min-h-7 w-7 px-0"><X size={14} aria-hidden="true" /></button>}
          </div>
          {notSaved && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <p role="alert" className="min-w-0 flex-1 text-[13px] text-danger">{notSaved.text}</p>
              {notSaved.again && <button type="button" onClick={notSaved.again} className="ui-button ui-button-sm">{t("settings.routing.models.again")}</button>}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
