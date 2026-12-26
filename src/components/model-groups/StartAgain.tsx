// "Start again from Hattera's draft": asks the server for the draft as it
// would be made now, shows what would change against the levels as they stand,
// and only then takes it. What the owner removed stays removed.
import { useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { errorText } from "@/lib/routing-errors";
import { fitGroups, selectionKey } from "@/lib/model-groups";
import { routingRoutes } from "../../../shared/api/routing";
import { LEVELS, type Level, type PoolDraftResponse, type PoolGroups, type PoolKey, type PoolResponse } from "../../../shared/routing";
import { ConfirmDialog } from "../ConfirmDialog";
import { LEVEL_NAMES } from "./level-names";

export interface PlaceChange {
  key: PoolKey;
  /** Null: in no level. */
  from: Level | null;
  to: Level | null;
}

/** Which models would stand in another level, hardest first; and the levels
 * where only the order would change. */
export function changesBetween(now: PoolGroups, then: PoolGroups): { moved: PlaceChange[]; reordered: Level[] } {
  const levelsOf = (groups: PoolGroups) => new Map(LEVELS.flatMap((level) => groups[level].map((key) => [selectionKey(key), { key, level }] as const)));
  const before = levelsOf(now), after = levelsOf(then);
  const moved = [...new Map([...after, ...before])].flatMap(([id, { key }]) => {
    const from = before.get(id)?.level ?? null, to = after.get(id)?.level ?? null;
    return from === to ? [] : [{ key, from, to }];
  });
  const stays = (groups: PoolGroups, other: ReadonlyMap<string, { level: Level }>, level: Level) =>
    groups[level].map(selectionKey).filter((id) => other.get(id)?.level === level).join("\n");
  return { moved, reordered: LEVELS.filter((level) => stays(now, after, level) !== stays(then, before, level)) };
}

export function StartAgain({ pool, groups, busy, nameOf, onStart }: {
  pool: PoolResponse;
  /** The levels as they are on screen. */
  groups: PoolGroups;
  busy: boolean;
  /** "Model, in Program". */
  nameOf: (entry: PoolKey) => string;
  /** Take the draft made from this version of the pool. */
  onStart: (version: number) => Promise<boolean>;
}) {
  const [asked, setAsked] = useState<PoolDraftResponse | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const ask = async () => {
    setReading(true);
    setError("");
    try {
      setAsked(await request(routingRoutes.poolDraft));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setReading(false);
    }
  };
  const { moved, reordered } = changesBetween(groups, asked ? fitGroups(asked.draft.groups, pool) : groups);
  // An older version that goes along with the newer one it stands behind is no
  // change of its own.
  const newer = new Map(pool.entries.map((entry) => [selectionKey(entry), entry.olderThan]));
  const same = (a: PlaceChange, b: PlaceChange | undefined) => b?.from === a.from && b.to === a.to;
  const shown = moved.filter((change) => {
    const head = newer.get(selectionKey(change.key));
    return !head || !same(change, moved.find((other) => selectionKey(other.key) === selectionKey(head)));
  });
  const place = (level: Level | null) => t(level ? LEVEL_NAMES[level] : "settings.routing.models.again.noLevel");
  const count = moved.length + reordered.length;
  return (
    <div data-models-again>
      <button type="button" disabled={busy || reading} onClick={() => void ask()} className="ui-button ui-button-sm">{t("settings.routing.models.again.action")}</button>
      {error && <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p>}
      <ConfirmDialog
        open={asked !== null}
        title={t("settings.routing.models.again.title")}
        body={t(count ? "settings.routing.models.again.body" : "settings.routing.models.again.nothing")}
        confirmLabel={t("settings.routing.models.again.confirm")}
        tone="neutral"
        pending={busy}
        onCancel={() => setAsked(null)}
        onConfirm={() => { if (asked) void onStart(asked.version).then(() => setAsked(null)); }}
      >
        {count > 0 && (
          <ul data-models-again-changes tabIndex={0} aria-label={t("settings.routing.models.again.changes")} className="max-h-[40vh] space-y-1 overflow-y-auto text-[13px] text-ink">
            {shown.map((change) => (
              <li key={selectionKey(change.key)} className="[overflow-wrap:anywhere]">
                {t("settings.routing.models.again.item", { model: nameOf(change.key), from: place(change.from), to: place(change.to) })}
              </li>
            ))}
            {reordered.map((level) => <li key={level}>{t("settings.routing.models.again.order", { level: t(LEVEL_NAMES[level]) })}</li>)}
          </ul>
        )}
      </ConfirmDialog>
    </div>
  );
}
