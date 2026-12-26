// Models that wait for the owner's word, while Hattera asks first: each with
// Hattera's suggestion to confirm, another level to choose, or to leave out.
// They take no work from the levels until then.
import { t } from "@/lib/i18n";
import { selectionKey } from "@/lib/model-groups";
import { type Level, type PoolKey, type PoolResponse, type PoolWaiting } from "../../../shared/routing";
import { LevelMenu } from "./LevelChanges";
import { LEVEL_NAMES } from "./level-names";

export function WaitingModels({ pool, busy, nameOf, accountOf, onPlace, onLeaveOut }: {
  pool: PoolResponse;
  busy: boolean;
  nameOf: (entry: PoolKey) => string;
  accountOf: (instanceId: string) => string;
  /** `level` null takes the suggestion as it is. */
  onPlace: (waiting: PoolWaiting, level: Level | null) => void;
  onLeaveOut: (waiting: PoolWaiting) => void;
}) {
  if (!pool.waiting.length) return null;
  return (
    <section data-models-waiting aria-label={t("settings.routing.models.waiting.title")} className="rounded-lg bg-inset px-3 py-2.5">
      <h4 className="text-[13px] font-medium text-ink">{t("settings.routing.models.waiting.title")}</h4>
      <ul className="mt-1 divide-y divide-hairline/30">
        {pool.waiting.map((waiting) => {
          const { key, suggestedGroup, replaces } = waiting;
          const model = nameOf(key);
          const level = suggestedGroup && t(LEVEL_NAMES[suggestedGroup]);
          return (
            <li key={selectionKey(key)} data-model-waiting={selectionKey(key)} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
              <div className="min-w-0 flex-1 basis-56">
                <p className="text-[13px] text-ink [overflow-wrap:anywhere]">{model} <span className="text-[11.5px] text-ink-secondary">· {accountOf(key.instanceId)}</span></p>
                <p className="text-[12px] text-ink-secondary">
                  {!level ? t("settings.routing.models.waiting.noSuggestion")
                    : replaces ? t("settings.routing.models.waiting.replaces", { level, older: nameOf(replaces) })
                      : t("settings.routing.models.waiting.suggested", { level })}
                </p>
              </div>
              <span className="flex flex-wrap items-center gap-1">
                {level
                  ? <button type="button" onClick={() => onPlace(waiting, null)} aria-label={t("settings.routing.models.changes.confirmAria", { model })} className="ui-button ui-button-sm">{t("settings.routing.models.changes.confirm")}</button>
                  : <LevelMenu text={t("settings.routing.models.chooseLevel")} label={t("settings.routing.models.chooseLevelAria", { model })} except={null} onPick={(item) => onPlace(waiting, item)} />}
                {level && <LevelMenu text={t("settings.routing.models.changes.change")} label={t("settings.routing.models.changes.changeAria", { model })} except={suggestedGroup} onPick={(item) => onPlace(waiting, item)} />}
                <button type="button" disabled={busy} onClick={() => onLeaveOut(waiting)} aria-label={t("settings.routing.models.waiting.leaveOutAria", { model })} className="ui-button ui-button-sm">{t("settings.routing.models.waiting.leaveOut")}</button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
