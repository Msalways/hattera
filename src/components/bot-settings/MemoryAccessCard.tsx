// Memory eval fix M8: what this bot's memory may read, chosen by the owner.
// Any bot can be given any scopes (personal, a project, work preferences, a
// peer's); its role's recipe is only the default. Each row is one scope,
// for the owner's own conversations or for conversations with someone else,
// always loaded or read on demand, with or without its sensitive facts.
//
// The server checks every grant and logs every change
// (server/routes/knowledge-access.ts). Hidden while knowledge is off (409)
// and for anyone but the owner (403). Fetched when the memory page opens.
import { Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { ApiError, request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { knowledgeRoutes } from "../../../shared/api/knowledge";
import type { BotMemoryAccessResponse, BotMemoryGrant } from "../../../shared/knowledge";
import { inputCls } from "./field";

const buttonCls = "rounded-lg bg-control px-3 py-1.5 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50";
const quietButtonCls = "rounded-md px-2 py-1 text-[12.5px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50";
const selectCls = "rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[12.5px] text-ink focus:outline-none";

const NEW_GRANT: BotMemoryGrant = { audience: "owner", scope: "project:", mode: "searchable", sensitive: false };

/** The grant rows as the owner edits them. Pure, so it renders in tests. */
export function MemoryAccessRows({ grants, busy, onChange }: {
  grants: readonly BotMemoryGrant[];
  busy: boolean;
  onChange: (grants: BotMemoryGrant[]) => void;
}) {
  const update = (index: number, change: Partial<BotMemoryGrant>) => onChange(grants.map((grant, at) => (at === index ? { ...grant, ...change } : grant)));
  if (grants.length === 0) return <p className="text-[12.5px] text-ink-secondary">{t("botSettings.memoryAccess.none")}</p>;
  return (
    <ul className="flex flex-col gap-2">
      {grants.map((grant, index) => (
        <li key={index} className="flex flex-wrap items-center gap-2">
          <input aria-label={t("botSettings.memoryAccess.scope")} value={grant.scope} disabled={busy}
            onChange={(event) => update(index, { scope: event.target.value.trim() })} className={`${inputCls} min-w-[11rem] flex-1`} />
          <select aria-label={t("botSettings.memoryAccess.audience")} value={grant.audience} disabled={busy} className={selectCls}
            onChange={(event) => update(index, { audience: event.target.value === "peer" ? "peer" : "owner" })}>
            <option value="owner">{t("botSettings.memoryAccess.audienceOwner")}</option>
            <option value="peer">{t("botSettings.memoryAccess.audiencePeer")}</option>
          </select>
          <select aria-label={t("botSettings.memoryAccess.mode")} value={grant.mode} disabled={busy} className={selectCls}
            onChange={(event) => update(index, { mode: event.target.value === "pinned" ? "pinned" : "searchable" })}>
            <option value="pinned">{t("botSettings.memoryAccess.modePinned")}</option>
            <option value="searchable">{t("botSettings.memoryAccess.modeSearchable")}</option>
          </select>
          <label className="flex items-center gap-1 text-[12.5px] text-ink-secondary">
            <input type="checkbox" checked={grant.sensitive} disabled={busy} onChange={(event) => update(index, { sensitive: event.target.checked })} />
            {t("botSettings.memoryAccess.sensitive")}
          </label>
          <button type="button" className={quietButtonCls} disabled={busy} aria-label={t("botSettings.memoryAccess.remove")}
            onClick={() => onChange(grants.filter((_, at) => at !== index))}>
            <Trash2 size={14} />
          </button>
        </li>
      ))}
    </ul>
  );
}

export function MemoryAccessCard({ botId, active }: { botId: string; active: boolean }) {
  const [access, setAccess] = useState<BotMemoryAccessResponse | null>(null);
  const [draft, setDraft] = useState<BotMemoryGrant[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    request(knowledgeRoutes.botAccess, { params: { botId } })
      .then((answer) => { if (!cancelled) { setAccess(answer); setDraft(null); } })
      .catch((failure: unknown) => {
        if (!cancelled && !(failure instanceof ApiError && (failure.status === 409 || failure.status === 403))) setError(t("botSettings.memoryAccess.error"));
      });
    return () => { cancelled = true; };
  }, [active, botId]);

  const send = async (call: () => Promise<BotMemoryAccessResponse>) => {
    setBusy(true);
    setError(null);
    try {
      setAccess(await call());
      setDraft(null);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 400 ? failure.message : t("botSettings.memoryAccess.error"));
    } finally {
      setBusy(false);
    }
  };

  if (!access) return error ? <div className="text-[12px] text-danger">{error}</div> : null;
  const grants = draft ?? access.grants;
  return (
    <section aria-label={t("botSettings.memoryAccess.title")} className="flex flex-col gap-2 border-t border-hairline/40 pt-4">
      <h3 className="text-[13px] font-semibold text-ink">{t("botSettings.memoryAccess.title")}</h3>
      <p className="text-[12.5px] text-ink-secondary">{t("botSettings.memoryAccess.hint")}</p>
      <p className="text-[12.5px] text-ink-secondary">
        {access.custom ? t("botSettings.memoryAccess.custom") : t("botSettings.memoryAccess.default", { role: access.role })}
      </p>
      <MemoryAccessRows grants={grants} busy={busy} onChange={setDraft} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={quietButtonCls} disabled={busy} onClick={() => setDraft([...grants, NEW_GRANT])}>
          <Plus size={14} className="mr-1 inline" />{t("botSettings.memoryAccess.add")}
        </button>
        <button type="button" className={buttonCls} disabled={busy || draft === null}
          onClick={() => void send(() => request(knowledgeRoutes.setBotAccess, { params: { botId }, body: { grants } }))}>
          {t("botSettings.memoryAccess.save")}
        </button>
        {access.custom && (
          <button type="button" className={quietButtonCls} disabled={busy}
            onClick={() => void send(() => request(knowledgeRoutes.resetBotAccess, { params: { botId } }))}>
            {t("botSettings.memoryAccess.reset")}
          </button>
        )}
      </div>
      {error && <div className="text-[12px] text-danger">{error}</div>}
    </section>
  );
}
