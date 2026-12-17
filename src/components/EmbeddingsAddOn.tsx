// K-17: the turn-on sheet of the vector search add-on. Nothing of it ships
// with Hattera; before anything is downloaded the owner sees each component,
// the total size and every licence (with the notice a licence requires), and
// accepts exactly that. Shown in Settings under the knowledge review. Hidden
// while knowledge is off (409) and for anyone but the owner (403).
// K-19: once everything is downloaded, the switch: on (vectors are added in
// the background, with progress), off (every vector goes, and on request the
// downloads too), and what the owner should know (the slower built-in scan,
// an embedder that stopped).
import { useCallback, useEffect, useState } from "react";
import { request, ApiError } from "@/lib/api";
import { t } from "@/lib/i18n";
import { knowledgeRoutes } from "../../shared/api/knowledge";
import type { EmbeddingComponentsResponse, EmbeddingsStatusResponse } from "../../shared/knowledge";

/** A download size: "300 MB", "1.2 GB". */
export function downloadSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

const button = "rounded-md px-2.5 py-1 text-[12.5px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50";

/** The acceptance for exactly what this sheet shows. */
export function acceptanceFor(sheet: EmbeddingComponentsResponse) {
  return {
    totalBytes: sheet.plan.totalBytes,
    licences: sheet.plan.components.flatMap((item) => item.licences.map(({ id, version }) => ({ id, version }))),
  };
}

export function EmbeddingsAddOn() {
  const [sheet, setSheet] = useState<EmbeddingComponentsResponse | null>(null);
  const [status, setStatus] = useState<EmbeddingsStatusResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextSheet, nextStatus] = await Promise.all([request(knowledgeRoutes.embeddingComponents), request(knowledgeRoutes.embeddings)]);
      setSheet(nextSheet);
      setStatus(nextStatus);
    } catch (failure) {
      if (!(failure instanceof ApiError && (failure.status === 409 || failure.status === 403))) setError(t("settings.embeddings.error"));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // While a download or a backfill runs, follow it.
  const following = sheet?.job.state === "downloading" || Boolean(status?.backfilling);
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => { void load(); }, 1500);
    return () => clearInterval(timer);
  }, [following, load]);

  if (!sheet) return error ? <div className="text-[12px] text-danger">{error}</div> : null;

  const act = async (send: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await send();
      await load();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("settings.embeddings.error"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EmbeddingsSheet sheet={sheet} status={status} busy={busy} error={error}
      onAccept={() => void act(() => request(knowledgeRoutes.acceptEmbeddingComponents, { body: acceptanceFor(sheet) }))}
      onRemove={() => void act(() => request(knowledgeRoutes.removeEmbeddingComponents))}
      onTurnOn={() => void act(() => request(knowledgeRoutes.turnOnEmbeddings))}
      onTurnOff={(deleteComponents) => void act(() => request(knowledgeRoutes.turnOffEmbeddings, { body: { deleteComponents } }))} />
  );
}

/** The sheet itself: each component with its size and licences, the total,
 * and the one action that starts the download. */
export function EmbeddingsSheet({ sheet, status = null, busy, error, onAccept, onRemove, onTurnOn = () => {}, onTurnOff = () => {} }: {
  sheet: EmbeddingComponentsResponse;
  status?: EmbeddingsStatusResponse | null;
  busy: boolean;
  error: string | null;
  onAccept: () => void;
  onRemove: () => void;
  onTurnOn?: () => void;
  onTurnOff?: (deleteComponents: boolean) => void;
}) {
  const { plan, job } = sheet;
  const downloading = job.state === "downloading";
  const anyInstalled = plan.components.some((item) => item.installed);
  const allInstalled = plan.components.every((item) => item.installed);
  const enabled = Boolean(status?.enabled);

  return (
    <section className="mt-6 flex flex-col gap-3" aria-labelledby="embeddings-add-on-title">
      <div>
        <h3 id="embeddings-add-on-title" className="text-[13px] font-medium text-ink">{t("settings.embeddings.title")}</h3>
        <p className="mt-1 text-[12.5px] text-ink-secondary">{t("settings.embeddings.hint")}</p>
      </div>
      <ul className="flex flex-col gap-2.5">
        {plan.components.map((item) => (
          <li key={item.kind} className="rounded-lg border border-hairline/40 px-3 py-2 text-[12.5px] text-ink">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium">{item.title}{item.version ? ` ${item.version}` : ""}</span>
              <span className="text-ink-secondary">
                {!item.supported ? t("settings.embeddings.unsupported")
                  : item.installed ? t("settings.embeddings.installed")
                  : item.bytes > 0 ? downloadSize(item.bytes) : t("settings.embeddings.sizeUnknown")}
              </span>
            </div>
            {item.licences.map((licence) => (
              <div key={licence.id} className="mt-1 text-ink-secondary">
                {t("settings.embeddings.licence", { name: licence.name, terms: licence.terms })}{" "}
                <a href={licence.url} target="_blank" rel="noreferrer" className="underline hover:text-ink">{t("settings.embeddings.readTerms")}</a>
                {licence.notice && <blockquote className="mt-1 border-l-2 border-hairline pl-2">{licence.notice}</blockquote>}
              </div>
            ))}
          </li>
        ))}
      </ul>
      {!plan.ready && <p className="text-[12.5px] text-ink-secondary">{t("settings.embeddings.notPinned")}</p>}
      {job.state === "downloading" && (
        <p role="status" className="text-[12.5px] text-ink-secondary">{t("settings.embeddings.downloading", { kind: job.kind, size: downloadSize(job.bytes) })}</p>
      )}
      {job.state === "failed" && <p role="alert" className="text-[12.5px] text-danger">{t("settings.embeddings.failed", { error: job.error })}</p>}
      {status && enabled && (
        <div role="status" className="flex flex-col gap-1 text-[12.5px] text-ink-secondary">
          <p>{t("settings.embeddings.progress", { embedded: status.embedded, facts: status.facts })}</p>
          {status.backfilling && <p>{t("settings.embeddings.backfilling")}</p>}
          {status.notice && <p>{status.notice}</p>}
          {status.embedder.state === "degraded" && <p className="text-danger">{t("settings.embeddings.degraded")}</p>}
          {status.embedder.state === "unavailable" && <p className="text-danger">{t("settings.embeddings.unavailable", { reason: status.embedder.reason ?? "" })}</p>}
          {status.error && <p className="text-danger">{t("settings.embeddings.backfillError", { error: status.error })}</p>}
        </div>
      )}
      {error && <p role="alert" className="text-[12.5px] text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {status && !enabled && allInstalled && (
          <button type="button" className={button} disabled={busy || status.blockers.length > 0} onClick={onTurnOn}>
            {t("settings.embeddings.turnOn")}
          </button>
        )}
        {enabled && (
          <>
            <button type="button" className={button} disabled={busy} onClick={() => onTurnOff(false)}>{t("settings.embeddings.turnOff")}</button>
            <button type="button" className={button} disabled={busy} onClick={() => onTurnOff(true)}>{t("settings.embeddings.turnOffDelete")}</button>
          </>
        )}
        {!allInstalled && (
          <button type="button" className={button} disabled={busy || downloading || !plan.ready}
            onClick={onAccept}>
            {t("settings.embeddings.accept", { size: downloadSize(plan.totalBytes) })}
          </button>
        )}
        {anyInstalled && !enabled && (
          <button type="button" className={button} disabled={busy || downloading}
            onClick={onRemove}>
            {t("settings.embeddings.remove")}
          </button>
        )}
      </div>
    </section>
  );
}
