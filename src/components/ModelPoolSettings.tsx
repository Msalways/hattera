// The Models screen: which model chats start on, the question about money for
// an account that needs it, and the setup: one group per level of difficulty,
// each with models from any providers side by side (model-groups/ModelGroups.tsx).
// Nothing has to be set up. Until the owner saves, the groups are Hattera's
// draft: one button accepts it, and the first change does the same. Every
// change is saved at once and can be undone (model-groups/use-model-saves.ts).
// Every name shown comes from the routing and engine APIs.
import { useLayoutEffect, useRef, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { firstInLine, placeOf, selectionKey } from "@/lib/model-groups";
import { useSettingsSpot } from "@/lib/settings-spot";
import { routingRoutes } from "../../shared/api/routing";
import { settingsSpot } from "../../shared/app-paths";
import { DEFAULT_LEVEL, LEVELS, type PoolAccount, type PoolEntry, type PoolKey, type PoolPatch, type PoolResponse } from "../../shared/routing";
import { useAppSelector, useStoreActions, shallowEqual } from "@/state/app-store";
import { AccountQuestions, AccountsAllowed } from "./model-groups/AccountSpending";
import { LEVEL_NAMES, ModelGroups } from "./model-groups/ModelGroups";
import { useModelSaves } from "./model-groups/use-model-saves";
import { Card } from "./SettingsPrimitives";

export { selectionKey } from "@/lib/model-groups";
export { errorText } from "@/lib/routing-errors";

/** "Engine name · model (variant)", with the engine's own display name. */
export function useSelectionLabel(): (selection: { instanceId: string; model: string; variant?: string }) => string {
  const state = useAppSelector((store) => ({ instances: store.instances }), shallowEqual);
  return (selection) => {
    const engine = state.instances.find((instance) => instance.instanceId === selection.instanceId)?.displayName ?? selection.instanceId;
    return `${engine} · ${selection.model}${selection.variant ? ` (${selection.variant})` : ""}`;
  };
}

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
  // The engine's own name for it; one its list does not have keeps its id.
  const nameOf = (entry: PoolKey) => {
    const listed = instances.find((instance) => instance.instanceId === entry.instanceId)?.models?.options.find((option) => option.id === entry.model)?.label;
    return `${listed ?? entry.model}${entry.variant ? ` (${entry.variant})` : ""}`;
  };
  const present = pool.entries.filter((entry) => entry.whyNot !== "removed");
  const usable = new Set(present.filter((entry) => entry.usable).map(selectionKey));
  const mine = pool.groupsBy === "owner";
  // What works now. A draft decides nothing until it is accepted, so while
  // there is one this reads the groups in use, not the ones on screen.
  const chats = firstInLine(mine ? shown : pool.groups, DEFAULT_LEVEL, (key) => usable.has(selectionKey(key))) ?? present.find((entry) => entry.usable) ?? null;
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
    const place = placeOf(shown, entry);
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
      <div data-models className="space-y-4">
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
                {chats ? t("settings.routing.models.chats", { model: nameOf(chats), account: accountOf(chats.instanceId) }) : t("settings.routing.models.nothingRuns")}
              </p>
              {!chats && <p className="mt-1 text-[13px] text-ink">{t("settings.routing.models.nothingRunsHow")}</p>}
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
                <p data-models-by={pool.groupsBy} className="min-w-0 flex-1 basis-64 text-[13px] leading-relaxed text-ink-secondary">
                  {t(mine ? "settings.routing.models.byOwner" : "settings.routing.models.byHattera")}
                </p>
                {!mine && placed && (
                  <button type="button" data-models-accept onClick={() => saves.accept(t("settings.routing.models.accepted"))} className="ui-button ui-button-primary shrink-0">
                    {t("settings.routing.models.accept")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        <AccountQuestions {...money} />

        {pool.entries.length > 0 && (
          <ModelGroups pool={pool} shown={shown} busy={busy} instances={instances} nameOf={nameOf} accountOf={accountOf} onMove={saves.move}
            checking={checking} onCheck={(entry) => void checkSignIn(entry)}
            onVendor={(entry, vendor) => save({ entries: [{ instanceId: entry.instanceId, model: entry.model, variant: entry.variant, vendor }] })}
            onLevelText={(level, text) => save({ levelText: { [level]: text } }, { text: t("settings.routing.models.level.saved", { level: t(LEVEL_NAMES[level]) }) })}
            onKeep={(entry) => void save(withStatus(entry, "in_pool"), { text: t("settings.routing.models.kept", { model: nameOf(entry) }) })}
            onRemove={remove} onRestore={restore} />
        )}

        <AccountsAllowed {...money} />

        {/* In reach wherever the list is scrolled. The live region is always
            there, so a screen reader hears each move. */}
        <div className={cn("sticky bottom-2 z-10", (said || notSaved) && "rounded-lg border border-hairline/60 bg-raised px-3 py-2 shadow-lg")}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink">
            <p role="status" data-models-said className={cn("min-w-0", said && "flex-1")}>{said?.text}</p>
            {said?.undo && <button ref={undoButton} type="button" disabled={busy} onClick={said.undo} className="ui-button ui-button-sm">{t("common.undo")}</button>}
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
