// P2-21: workspace cleanup under Projects. Lists the janitor's report: what
// can go (merged and clean), what is stale (unmerged, idle), what is kept
// and why, and worktrees made outside Hattera. Nothing is removed until the
// owner presses Clean up; a stale workspace goes only when the owner picks
// it; a worktree made by hand is adopted only on the owner's word.
import { useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { settingsSpot } from "../../shared/app-paths";
import { janitorRoutes, type JanitorEntryWire, type JanitorReportWire } from "../../shared/api/workspaces";
import { useServerResource } from "@/state/server-cache";
import { errorText } from "./ModelPoolSettings";
import { Card } from "./SettingsPrimitives";

const loadReport = () => request(janitorRoutes.report);
const CLASS_LABEL: Record<JanitorEntryWire["class"], () => string> = {
  remove: () => t("settings.workspaces.class.remove"),
  stale: () => t("settings.workspaces.class.stale"),
  keep: () => t("settings.workspaces.class.keep"),
  adoptable: () => t("settings.workspaces.class.adoptable"),
  foreign: () => t("settings.workspaces.class.foreign"),
};

function EntryRow({ entry, busy, picked, onPick, onAdopt }: { entry: JanitorEntryWire; busy: boolean; picked: boolean; onPick: () => void; onAdopt: () => void }) {
  return (
    <li data-janitor-class={entry.class} className="rounded-lg bg-inset px-3 py-2 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-mono text-ink">{entry.branch ?? entry.path}</div>
        <span className="text-ink-secondary">{CLASS_LABEL[entry.class]()}</span>
      </div>
      <div className="font-mono text-ink-secondary">{entry.path}</div>
      {entry.reasons.length > 0 && <div className="text-ink-secondary">{entry.reasons.join(" · ")}</div>}
      {entry.class === "stale" && entry.workspaceId && (
        <label className="mt-1 flex items-center gap-2 text-ink-secondary">
          <input type="checkbox" checked={picked} disabled={busy} onChange={onPick} />
          {t("settings.workspaces.removeStale")}
        </label>
      )}
      {entry.class === "adoptable" && (
        <button type="button" className="ui-button ui-button-sm mt-1 rounded-lg" disabled={busy} onClick={onAdopt}>{t("settings.workspaces.adopt")}</button>
      )}
    </li>
  );
}

export function WorkspaceCleanup() {
  const read = useServerResource<JanitorReportWire>("workspace-janitor", loadReport);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const entries = read.data?.entries ?? [];
  const removable = entries.filter((entry) => entry.class === "remove").length + picked.size;
  const act = async (action: () => Promise<JanitorReportWire>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      read.set(await action());
      setPicked(new Set());
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const toggle = (workspaceId: string) => {
    const next = new Set(picked);
    if (next.has(workspaceId)) next.delete(workspaceId);
    else next.add(workspaceId);
    setPicked(next);
  };
  return (
    // The spot Needs you's workspace notices link to.
    <div id={settingsSpot.workspaces}>
    <Card title={t("settings.workspaces.title")} subtitle={t("settings.workspaces.subtitle", { days: read.data?.staleDays ?? 7 })}>
      {read.status === "error" && <p role="alert" className="text-[12px] text-danger">{errorText(read.error)}</p>}
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      {entries.length === 0
        ? <p className="text-[12px] text-ink-secondary">{t("settings.workspaces.none")}</p>
        : (
          <ul className="space-y-2">
            {entries.map((entry) => (
              <EntryRow key={entry.path} entry={entry} busy={busy} picked={entry.workspaceId !== null && picked.has(entry.workspaceId)}
                onPick={() => entry.workspaceId && toggle(entry.workspaceId)}
                onAdopt={() => void act(async () => {
                  await request(janitorRoutes.adopt, { body: { path: entry.path } });
                  return request(janitorRoutes.report);
                })} />
            ))}
          </ul>
        )}
      <button type="button" className="ui-button ui-button-sm mt-3 rounded-lg" disabled={busy || removable === 0}
        onClick={() => void act(async () => (await request(janitorRoutes.apply, { body: picked.size ? { stale: [...picked] } : {} })).report)}>
        {t("settings.workspaces.apply", { count: removable })}
      </button>
    </Card>
    </div>
  );
}
