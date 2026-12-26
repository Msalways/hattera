// How hard a piece of work is and which model took it, on every row that
// shows work: the level, the one sentence of whoever handed it out, and why
// this model. The owner can say another level while that still does
// something: before the work starts, or for when it is handed out again.
import { useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { errorText } from "@/lib/routing-errors";
import { routingRoutes } from "../../shared/api/routing";
import { isLevel, LEVELS, type Level, type RunView } from "../../shared/routing";
import { LEVEL_NAMES } from "./model-groups/level-names";

const name = (level: Level) => t(LEVEL_NAMES[level]);

/** The level and the reason, in words. */
export function LevelInWords({ level, said, reason }: { level: Level; said: Level | null; reason: string | null }) {
  return (
    <>
      <span data-work-level={level} className="font-medium text-ink">{name(level)}</span>
      {said !== null && said !== level && <span className="text-ink-secondary"> · {t("work.level.saidOther", { level: name(said) })}</span>}
      {reason && <span data-work-reason className="text-ink-secondary [overflow-wrap:anywhere]"> · {t("settings.routing.models.level.quoted", { text: reason })}</span>}
    </>
  );
}

export function WorkLevel({ run, onChanged }: { run: Pick<RunView, "id" | "work">; onChanged: (run: RunView) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { work } = run;
  if (!work) return null;
  const set = async (level: Level | null) => {
    setBusy(true);
    setError("");
    try {
      onChanged((await request(routingRoutes.setRunLevel, { params: { runId: run.id }, body: { level } })).run);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-work={run.id} className="space-y-0.5">
      <p><LevelInWords level={work.level} said={work.said} reason={work.reason} /></p>
      {work.why && <p data-work-why className="text-ink-secondary [overflow-wrap:anywhere]">{work.why}</p>}
      {work.change === null
        ? work.ownerLevel && work.ownerLevel !== work.level && <p>{t("work.level.yours", { level: name(work.ownerLevel) })}</p>
        : (
          <label className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-secondary">
            {t(work.change === "now" ? "work.level.changeNow" : "work.level.changeNext")}
            <select value={work.ownerLevel ?? ""} disabled={busy} onChange={(event) => void set(isLevel(event.target.value) ? event.target.value : null)}
              className="cursor-pointer rounded-lg border border-hairline/40 bg-card px-2 py-0.5 text-[12px] text-ink disabled:opacity-50">
              <option value="">{t(work.said ? "work.level.asSaid" : "work.level.notSaid", { level: name(work.said ?? work.level) })}</option>
              {LEVELS.map((level) => <option key={level} value={level}>{name(level)}</option>)}
            </select>
          </label>
        )}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </div>
  );
}
