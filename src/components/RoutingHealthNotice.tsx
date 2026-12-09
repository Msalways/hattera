// The routing spine's health (phase 1 follow-up "spine store errors fall
// back quietly"), at the top of Settings, AI, Model routing. While a
// hattera.db read or write behind a spine hook is failing it shows a
// warning with the last failure and its time; once every failed operation
// has worked again it says so, with when. Nothing while nothing has failed
// since the spine started. Read from GET /api/routing/health; "Check again"
// reads it anew. When features.routingSpine is on but the spine failed to
// start at boot (A3), an error with the reason and the way out: restore or
// install for a database this build cannot open, the copy taken before a
// failed migration, then restart; the rest of Hattera keeps working.
import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { SpineHealthResponse, SpineStart } from "../../shared/routing";
import { errorText } from "./ModelPoolSettings";

const when = (at: number) => new Date(at).toLocaleString();

export function RoutingHealthNotice() {
  const [health, setHealth] = useState<SpineHealthResponse | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setHealth(await request(routingRoutes.health));
      setError("");
    } catch (cause) {
      setError(errorText(cause));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const check = (
    <button type="button" onClick={() => void load()} className="mt-2 rounded-md border border-current/30 px-2 py-0.5 text-[12px] font-medium hover:bg-current/10">
      {t("settings.routing.health.check")}
    </button>
  );
  if (error) {
    return <p role="alert" data-routing-health="unknown" className="text-[12px] text-danger">{t("settings.routing.health.loadError", { error })}</p>;
  }
  if (!health || health.status === "ok") return null;
  if (health.start.state === "failed") return <StartFailedNotice start={health.start} />;
  const last = health.lastMessage ?? "";
  if (health.status === "failing") {
    return (
      <div role="alert" data-routing-health="failing" className="rounded-xl border border-warning/25 bg-warning/10 p-4 text-[12px] leading-relaxed text-warning">
        <p className="font-medium">{t("settings.routing.health.failingTitle")}</p>
        <p className="mt-1">{t("settings.routing.health.failingBody", { count: health.failures, first: when(health.firstFailureAt!) })}</p>
        <p data-routing-health-last="" className="mt-1">{t("settings.routing.health.last", { time: when(health.lastFailureAt!), message: last })}</p>
        {check}
      </div>
    );
  }
  return (
    <div role="status" data-routing-health="recovered" className="rounded-xl border border-success/25 bg-success/10 p-4 text-[12px] leading-relaxed text-success">
      <p className="font-medium">{t("settings.routing.health.recoveredTitle", { time: when(health.recoveredAt!) })}</p>
      <p data-routing-health-last="" className="mt-1">{t("settings.routing.health.recoveredBody", { count: health.failures, time: when(health.lastFailureAt!), message: last })}</p>
      {check}
    </div>
  );
}

/** What the owner can do about a spine that did not start, by cause. */
function wayOut(start: Extract<SpineStart, { state: "failed" }>): string {
  if (start.backupFile) return t("settings.routing.health.startFailed.migration", { backup: start.backupFile });
  if (start.code === "schema_too_new" || start.code === "unknown_migration" || start.code === "checksum_mismatch") {
    return t("settings.routing.health.startFailed.otherBuild", { backups: start.backupsDir, file: start.file });
  }
  return t("settings.routing.health.startFailed.other");
}

function StartFailedNotice({ start }: { start: Extract<SpineStart, { state: "failed" }> }) {
  return (
    <div role="alert" data-routing-health="not_started" className="rounded-xl border border-danger/25 bg-danger/10 p-4 text-[12px] leading-relaxed text-danger">
      <p className="font-medium">{t("settings.routing.health.startFailed.title", { time: when(start.at) })}</p>
      <p data-routing-health-reason="" className="mt-1 break-words">{start.reason}</p>
      <p data-routing-health-way-out="" className="mt-1 break-words">{wayOut(start)}</p>
      <p className="mt-1">{t("settings.routing.health.startFailed.meanwhile")}</p>
    </div>
  );
}
