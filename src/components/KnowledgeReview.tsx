// K-14: what knowledge proposes, for the owner to accept, reject or edit:
// proposed facts by scope (sensitive first) with the words they came from,
// entities that may be one, and facts that disagree. Shown in Settings under
// About me. Hidden while knowledge is off (409) and for anyone but the owner (403).
import { useEffect, useState } from "react";
import { request, ApiError } from "@/lib/api";
import { t } from "@/lib/i18n";
import { knowledgeRoutes } from "../../shared/api/knowledge";
import { settingsSpot } from "../../shared/app-paths";
import type { KnowledgeReviewResponse, KnowledgeSearchResponse, KnowledgeWhyResponse, ReviewFact } from "../../shared/knowledge";

const button = "rounded-md px-2 py-1 text-[12.5px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50";

export function KnowledgeReview() {
  const [list, setList] = useState<KnowledgeReviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState<{ id: number; statement: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    request(knowledgeRoutes.review)
      .then((answer) => { if (!cancelled) setList(answer); })
      .catch((failure: unknown) => { if (!cancelled && !(failure instanceof ApiError && (failure.status === 409 || failure.status === 403))) setError(true); });
    return () => { cancelled = true; };
  }, []);

  const act = async (send: () => Promise<KnowledgeReviewResponse>) => {
    setBusy(true);
    setError(false);
    try {
      setList(await send());
      setEditing(null);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  if (!list) return error ? <div className="text-[12px] text-danger">{t("settings.knowledge.error")}</div> : null;
  const params = (id: number) => ({ id: String(id) });

  const factRow = (fact: ReviewFact, actions: React.ReactNode) => (
    <li key={fact.id} className="flex flex-col gap-1 text-[13px] text-ink">
      <div>
        {fact.statement}
        {fact.sensitivity !== "normal" && <span className="ml-2 text-[11.5px] text-danger">{t("settings.knowledge.sensitive")}</span>}
        {fact.status === "active" && <span className="ml-2 text-[11.5px] text-ink-secondary">{t("settings.knowledge.inUse")}</span>}
        {fact.peer && <span className="ml-2 text-[11.5px] text-ink-secondary">{t("settings.knowledge.fromPeer", { peer: fact.peer })}</span>}
      </div>
      {fact.sources.map((source) => (
        <blockquote key={`${source.episodeId}:${source.span}`} className="border-l-2 border-hairline pl-2 text-[12px] text-ink-secondary">
          "{source.span}" <span>({new Date(source.at).toISOString().slice(0, 10)}, {source.principal})</span>
        </blockquote>
      ))}
      {editing?.id === fact.id ? (
        <div className="flex flex-wrap gap-2">
          <input aria-label={t("settings.knowledge.edit")} value={editing.statement} onChange={(event) => setEditing({ id: fact.id, statement: event.target.value })}
            className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[13px] text-ink focus:outline-none" />
          <button type="button" className={button} disabled={busy || !editing.statement.trim()}
            onClick={() => void act(() => request(knowledgeRoutes.editFact, { params: params(fact.id), body: { statement: editing.statement } }))}>
            {t("settings.knowledge.save")}
          </button>
          <button type="button" className={button} onClick={() => setEditing(null)}>{t("settings.knowledge.cancel")}</button>
        </div>
      ) : <div className="flex flex-wrap gap-1">{actions}</div>}
    </li>
  );

  return (
    <div id={settingsSpot.knowledgeReview} className="mt-1 rounded-lg border border-hairline/40 bg-inset p-3">
      <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
        {t("settings.knowledge.title")}
        {list.count > 0 && <span className="rounded-full bg-accent px-2 text-[11.5px] text-white" aria-label={t("settings.knowledge.count", { count: list.count })}>{list.count}</span>}
      </div>
      <p className="mt-0.5 text-[12px] text-ink-secondary">{list.count ? t("settings.knowledge.hint") : t("settings.knowledge.empty")}</p>
      {list.scopes.map((scope) => (
        <section key={scope.scope} className="mt-2">
          <div className="text-[12px] font-medium text-ink-secondary">{scope.scope}</div>
          <ul className="mt-1 flex flex-col gap-2">
            {scope.facts.map((fact) => factRow(fact, <>
              <button type="button" className={button} disabled={busy} onClick={() => void act(() => request(knowledgeRoutes.acceptFact, { params: params(fact.id) }))}>{t("settings.knowledge.accept")}</button>
              <button type="button" className={button} disabled={busy} onClick={() => void act(() => request(knowledgeRoutes.rejectFact, { params: params(fact.id) }))}>{t("settings.knowledge.reject")}</button>
              <button type="button" className={button} disabled={busy} onClick={() => setEditing({ id: fact.id, statement: fact.statement })}>{t("settings.knowledge.edit")}</button>
            </>))}
          </ul>
        </section>
      ))}
      {list.merges.map((merge) => (
        <section key={`merge-${merge.reviewId}`} className="mt-2 text-[13px] text-ink">
          <div className="text-[12px] font-medium text-ink-secondary">{t("settings.knowledge.merge", { scope: merge.scope })}</div>
          <ul className="mt-1 flex flex-col gap-1">
            {merge.entities.map((entity) => (
              <li key={entity.id} className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1">{entity.name}{entity.aliases.length ? ` (${entity.aliases.join(", ")})` : ""}</span>
                <button type="button" className={button} disabled={busy}
                  onClick={() => void act(() => request(knowledgeRoutes.acceptItem, { params: params(merge.reviewId), body: { into: entity.id } }))}>
                  {t("settings.knowledge.mergeInto")}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className={button} disabled={busy} onClick={() => void act(() => request(knowledgeRoutes.rejectItem, { params: params(merge.reviewId) }))}>{t("settings.knowledge.keepApart")}</button>
        </section>
      ))}
      {list.conflicts.map((conflict) => (
        <section key={`conflict-${conflict.reviewId}`} className="mt-2">
          <div className="text-[12px] font-medium text-ink-secondary">
            {conflict.decided === "supersede" ? t("settings.knowledge.decidedChange") : conflict.decided === "coexist" ? t("settings.knowledge.decidedBoth") : t("settings.knowledge.conflict")}
          </div>
          <ul className="mt-1 flex flex-col gap-2">
            {conflict.facts.map((fact) => factRow(fact,
              <button type="button" className={button} disabled={busy}
                onClick={() => void act(() => request(knowledgeRoutes.acceptItem, { params: params(conflict.reviewId), body: { keep: fact.id } }))}>
                {t("settings.knowledge.keepThis")}
              </button>))}
          </ul>
          <button type="button" className={button} disabled={busy}
            onClick={() => void act(() => request(knowledgeRoutes.acceptItem, { params: params(conflict.reviewId), body: { keep: "both" } }))}>
            {t("settings.knowledge.keepBoth")}
          </button>
        </section>
      ))}
      {error && <div className="mt-2 text-[12px] text-danger">{t("settings.knowledge.error")}</div>}
      <KnowledgeCorrections />
    </div>
  );
}

/** K-15: search what is known, then ask why, edit, retract or delete a fact
 * for privacy. A privacy delete is confirmed first, with the notice that
 * earlier backups still hold the words. */
function KnowledgeCorrections() {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<KnowledgeSearchResponse | null>(null);
  const [why, setWhy] = useState<{ id: number; answer: KnowledgeWhyResponse } | null>(null);
  const [editing, setEditing] = useState<{ id: number; statement: string } | null>(null);
  const [deleting, setDeleting] = useState<{ id: number; notice: string; facts: number; episodes: number } | null>(null);
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(false);
    try {
      await work();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  const search = () => run(async () => {
    setWhy(null);
    setEditing(null);
    setDeleting(null);
    setFound(await request(knowledgeRoutes.search, { query: { q: query } }));
  });
  const params = (id: number) => ({ id: String(id) });

  return (
    <section className="mt-3 border-t border-hairline/40 pt-2">
      <div className="text-[13px] font-medium text-ink">{t("settings.knowledge.search.title")}</div>
      <form className="mt-1 flex gap-2" onSubmit={(event) => { event.preventDefault(); if (query.trim()) void search(); }}>
        <input aria-label={t("settings.knowledge.search.title")} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("settings.knowledge.search.placeholder")}
          className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-panel px-2 py-1 text-[13px] text-ink focus:outline-none" />
        <button type="submit" className={button} disabled={busy || !query.trim()}>{t("settings.knowledge.search.go")}</button>
      </form>
      {done && <div className="mt-1 text-[12px] text-ink-secondary" role="status">{done}</div>}
      {found && (
        <ul className="mt-2 flex flex-col gap-2">
          {found.lines.map((line) => {
            const id = line.ref?.startsWith("f:") ? Number(line.ref.slice(2)) : null;
            return (
              <li key={line.text} className="flex flex-col gap-1 text-[13px] text-ink">
                <div>{line.text}</div>
                {id !== null && (
                  <div className="flex flex-wrap gap-1">
                    <button type="button" className={button} disabled={busy} onClick={() => void run(async () => setWhy({ id, answer: await request(knowledgeRoutes.why, { params: params(id) }) }))}>{t("settings.knowledge.why")}</button>
                    <button type="button" className={button} disabled={busy} onClick={() => setEditing({ id, statement: "" })}>{t("settings.knowledge.edit")}</button>
                    <button type="button" className={button} disabled={busy}
                      onClick={() => void run(async () => { await request(knowledgeRoutes.retract, { params: params(id) }); setDone(t("settings.knowledge.retracted")); await search(); })}>
                      {t("settings.knowledge.retract")}
                    </button>
                    <button type="button" className={button} disabled={busy}
                      onClick={() => void run(async () => {
                        const preview = await request(knowledgeRoutes.privacyDelete, { body: { factIds: [id] } });
                        setDeleting({ id, notice: preview.notice, facts: preview.facts, episodes: preview.episodes });
                      })}>
                      {t("settings.knowledge.delete")}
                    </button>
                  </div>
                )}
                {why?.id === id && (why.answer.ownerEdit
                  ? <div className="text-[12px] text-ink-secondary">{t("settings.knowledge.ownerEdit")}</div>
                  : why.answer.sources.map((source) => (
                    <blockquote key={`${source.episodeId}:${source.span}`} className="border-l-2 border-hairline pl-2 text-[12px] text-ink-secondary">
                      "{source.span}" <span>({new Date(source.at).toISOString().slice(0, 10)}, {source.principal})</span>
                    </blockquote>)))}
                {editing?.id === id && id !== null && (
                  <div className="flex flex-wrap gap-2">
                    <input aria-label={t("settings.knowledge.edit")} value={editing.statement} onChange={(event) => setEditing({ id, statement: event.target.value })}
                      className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-panel px-2 py-1 text-[13px] text-ink focus:outline-none" />
                    <button type="button" className={button} disabled={busy || !editing.statement.trim()}
                      onClick={() => void run(async () => { await request(knowledgeRoutes.editActive, { params: params(id), body: { statement: editing.statement } }); setEditing(null); await search(); })}>
                      {t("settings.knowledge.save")}
                    </button>
                  </div>
                )}
                {deleting?.id === id && (
                  <div role="alertdialog" className="rounded-md border border-danger/40 p-2 text-[12px] text-ink">
                    <p>{t("settings.knowledge.deleteWhat", { facts: deleting.facts, episodes: deleting.episodes })}</p>
                    <p className="mt-1 text-ink-secondary">{deleting.notice}</p>
                    <p className="mt-1 text-ink-secondary">{t("settings.knowledge.deleteOutside")}</p>
                    <div className="mt-1 flex gap-1">
                      <button type="button" className={button} disabled={busy}
                        onClick={() => void run(async () => {
                          const result = await request(knowledgeRoutes.privacyDelete, { body: { factIds: [id], confirm: true } });
                          setDeleting(null);
                          setDone(result.notice);
                          await search();
                        })}>
                        {t("settings.knowledge.deleteConfirm")}
                      </button>
                      <button type="button" className={button} onClick={() => setDeleting(null)}>{t("settings.knowledge.cancel")}</button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && <div className="mt-2 text-[12px] text-danger">{t("settings.knowledge.error")}</div>}
    </section>
  );
}
