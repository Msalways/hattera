// What Hattera changed in the levels by itself, and what it learned from how
// work turned out (always in sight while it holds, with Undo), for the owner to confirm or
// change: one quiet line about what is new since they last looked here, and a
// short history behind it. Not answering changes nothing. When it was last
// looked at is remembered on this device only; the history is the server's.
import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { selectionKey } from "@/lib/model-groups";
import { LEVELS, type LearnedLevel, type Level, type PoolKey, type PoolLevelChange, type PoolResponse } from "../../../shared/routing";
import { SidebarPopoverMenu } from "../SidebarPopoverMenu";
import { LEVEL_NAMES } from "./level-names";

const LOOKED_KEY = "hattera.models.looked-at";
const readLooked = (): number => {
  try { return Number(localStorage.getItem(LOOKED_KEY)) || 0; } catch { return 0; }
};
const writeLooked = (at: number) => {
  try { localStorage.setItem(LOOKED_KEY, String(at)); } catch { /* Private browsing: the line shows again next time. */ }
};

export function LevelChanges({ pool, busy, nameOf, accountOf, onConfirm, onUndo, onUndoLearned, onMove }: {
  pool: PoolResponse;
  busy: boolean;
  nameOf: (entry: PoolKey) => string;
  accountOf: (instanceId: string) => string;
  onConfirm: (changes: readonly PoolLevelChange[]) => void;
  onUndo: (change: PoolLevelChange) => void;
  onUndoLearned: (learned: LearnedLevel) => void;
  onMove: (change: PoolLevelChange, to: Level) => void;
}) {
  // What was seen before this visit: the line stays while they read it.
  const [seen] = useState(readLooked);
  const [open, setOpen] = useState(false);
  const changes = [...pool.levelChanges].sort((a, b) => b.at - a.at);
  const newest = changes[0]?.at ?? 0;
  useEffect(() => {
    if (newest > readLooked()) writeLooked(newest);
  }, [newest]);
  const learned = pool.learnedLevels ?? [];
  if (!changes.length && !learned.length) return null;

  const byKey = new Map(pool.entries.map((entry) => [selectionKey(entry), entry]));
  // The owner answers for a place only while it is still Hattera's.
  const asks = (change: PoolLevelChange) => !change.undone && byKey.get(selectionKey(change.key))?.placedBy === "hattera";
  const words = (change: PoolLevelChange): string => {
    const model = nameOf(change.key);
    const account = accountOf(change.key.instanceId);
    const level = t(LEVEL_NAMES[change.to]);
    if (change.from !== null) return t("settings.routing.models.changes.moved", { model, account, from: t(LEVEL_NAMES[change.from]), to: level });
    const older = pool.entries.find((entry) => entry.olderThan && selectionKey(entry.olderThan) === selectionKey(change.key));
    return older
      ? t("settings.routing.models.changes.replaced", { model, account, level, older: nameOf(older) })
      : t("settings.routing.models.changes.joined", { model, account, level });
  };
  const news = changes.filter((change) => change.at > seen && asks(change));
  const unanswered = changes.filter(asks);
  return (
    <div data-level-changes className="text-[12px] text-ink-secondary">
      {learned.length > 0 && (
        <ul data-learned-levels className="space-y-1">
          {learned.map((one) => {
            const words = { role: one.roleId, level: t(LEVEL_NAMES[one.level]), to: t(LEVEL_NAMES[one.to]), misses: one.misses, of: one.of, model: nameOf(one.key), account: accountOf(one.key.instanceId) };
            return (
              <li key={`${one.roleId} ${one.level} ${selectionKey(one.key)}`} data-learned-level={one.level} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">{t("settings.routing.models.learned", words)}</span>
                <button type="button" disabled={busy} onClick={() => onUndoLearned(one)} aria-label={t("settings.routing.models.learned.undoAria", words)} className="ui-button ui-button-sm shrink-0">{t("common.undo")}</button>
              </li>
            );
          })}
        </ul>
      )}
      {changes.length > 0 && <p className="flex flex-wrap items-baseline gap-x-2">
        {news.length > 0 && <span data-level-news className="text-ink">{news.length === 1 ? words(news[0]!) : t("settings.routing.models.changes.many", { count: news.length })}</span>}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="rounded-sm underline decoration-dotted underline-offset-2 hover:text-ink">
          {t(open ? "settings.routing.models.changes.hide" : "settings.routing.models.changes.show")}
        </button>
      </p>}
      {open && changes.length > 0 && (
        <div className="mt-1 rounded-lg bg-inset px-3 py-1.5">
          <ul className="divide-y divide-hairline/30">
            {changes.map((change) => {
              const model = nameOf(change.key);
              return (
                <li key={change.id} data-level-change={change.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
                  <span className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">{words(change)} · {new Date(change.at).toLocaleDateString()}</span>
                  {change.undone && <span>{t("settings.routing.models.changes.undone")}</span>}
                  {asks(change) && (
                    <span className="flex shrink-0 items-center gap-1">
                      <button type="button" disabled={busy} onClick={() => onConfirm([change])} aria-label={t("settings.routing.models.changes.confirmAria", { model })} className="ui-button ui-button-sm">{t("settings.routing.models.changes.confirm")}</button>
                      <LevelMenu text={t("settings.routing.models.changes.change")} label={t("settings.routing.models.changes.changeAria", { model })} except={change.to} onPick={(level) => onMove(change, level)} />
                      <button type="button" disabled={busy} onClick={() => onUndo(change)} aria-label={t("settings.routing.models.changes.undoAria", { model })} className="ui-button ui-button-sm">{t("common.undo")}</button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {unanswered.length > 1 && (
            <button type="button" disabled={busy} onClick={() => onConfirm(unanswered)} className="ui-button ui-button-sm my-1.5">{t("settings.routing.models.changes.confirmAll")}</button>
          )}
        </div>
      )}
    </div>
  );
}

/** A button that opens the levels to choose from. */
export function LevelMenu({ label, text, except, onPick }: { label: string; text: string; except: Level | null; onPick: (level: Level) => void }) {
  return (
    <SidebarPopoverMenu compact ariaLabel={label} triggerClassName="flex"
      items={LEVELS.filter((level) => level !== except).map((level) => ({ key: `to-${level}`, label: t("settings.routing.models.moveTo", { level: t(LEVEL_NAMES[level]) }), onSelect: () => onPick(level) }))}
      renderTrigger={() => <span className="ui-button ui-button-sm">{text}</span>} />
  );
}
