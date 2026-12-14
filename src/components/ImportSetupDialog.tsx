// H-1: one confirmation after a team import. The package suggested roles for
// its bots, skills to turn on and working folders; the import applied none
// of it. Apply all sends the person's choices once; Skip leaves the team as
// the import made it. The rules are the server's (server/import-setup.ts).
import { useState } from "react";

import { api } from "@/lib/api";
import { t } from "@/lib/i18n";
import type { ImportSetupChoices, ImportSetupPlan } from "../../shared/import-setup";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";

export function ImportSetupDialog({ plan, teamName, onDone }: { plan: ImportSetupPlan; teamName: string; onDone: () => void }) {
  const [replace, setReplace] = useState<Set<string>>(new Set());
  const [folder, setFolder] = useState("");
  const [leadAuto, setLeadAuto] = useState(false);
  const [warning, setWarning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const lead = plan.lead && !plan.lead.alreadyAtLeast ? plan.lead : null;

  const apply = async (acknowledgeLocalAuto: boolean) => {
    setSaving(true);
    setError("");
    const choices: ImportSetupChoices = {
      ...(replace.size ? { replaceRoles: [...replace] } : {}),
      ...(plan.folders.length && folder.trim() ? { folder: folder.trim() } : {}),
      ...(leadAuto ? { leadApproveForMe: true } : {}),
      ...(acknowledgeLocalAuto ? { acknowledgeLocalAuto: true } : {}),
    };
    try {
      // SAFETY: this endpoint is owned by the app and returns ImportSetupResult.
      await api(`/api/teams/imports/${encodeURIComponent(plan.installId)}/setup`, { method: "POST", body: JSON.stringify(choices) });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const confirm = () => {
    // The local warning is confirmed before the lead on this computer moves.
    if (leadAuto && lead?.local) return setWarning(true);
    void apply(false);
  };
  const toggleReplace = (roleId: string) => setReplace((current) => {
    const next = new Set(current);
    if (next.has(roleId)) next.delete(roleId);
    else next.add(roleId);
    return next;
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6">
      <div role="dialog" aria-modal="true" aria-labelledby="import-setup-title"
        className="flex max-h-[calc(100dvh-3rem)] w-full max-w-[520px] flex-col rounded-2xl border border-hairline/50 bg-panel p-5 shadow-2xl">
        <h2 id="import-setup-title" className="text-[15px] font-semibold text-ink">{t("importSetup.title", { name: teamName })}</h2>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-secondary">{t("importSetup.intro")}</p>
        <div className="mt-4 flex min-h-0 flex-col gap-4 overflow-y-auto">
          {plan.roles.length > 0 && (
            <section>
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-tertiary">{t("importSetup.roles")}</h3>
              <ul className="mt-1.5 flex flex-col gap-1.5 text-[13px] text-ink">
                {plan.roles.map((row) => (
                  <li key={`${row.botId}-${row.roleId}`}>
                    <span>{t("importSetup.roleLine", { bot: row.botName, role: row.roleId })}</span>
                    {row.spineOff && <span className="block text-[12px] text-ink-secondary">{t("importSetup.roleSpineOff")}</span>}
                    {row.unknownRole && <span className="block text-[12px] text-ink-secondary">{t("importSetup.roleUnknown", { role: row.roleId })}</span>}
                    {!row.spineOff && !row.unknownRole && row.current.length > 0 && (
                      <label className="mt-0.5 flex items-center gap-2 text-[12px] text-ink-secondary">
                        <input type="checkbox" checked={replace.has(row.roleId)} onChange={() => toggleReplace(row.roleId)} />
                        {t("importSetup.roleReplace", { names: row.current.join(", ") })}
                      </label>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {plan.skills.length > 0 && (
            <section>
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-tertiary">{t("importSetup.skills")}</h3>
              <ul className="mt-1.5 flex flex-col gap-1 text-[13px] text-ink">
                {plan.skills.map((row) => <li key={row.botId}>{t("importSetup.skillLine", { bot: row.botName, skills: row.names.join(", ") })}</li>)}
              </ul>
            </section>
          )}
          {plan.folders.length > 0 && (
            <section>
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-tertiary">{t("importSetup.folders")}</h3>
              <label className="mt-1.5 flex flex-col gap-1 text-[12px] text-ink-secondary">
                {t("importSetup.folderBase")}
                <input value={folder} onChange={(event) => setFolder(event.target.value)} placeholder={t("importSetup.folderPlaceholder")}
                  className="rounded-lg border border-hairline bg-raised px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-accent" />
              </label>
              <ul className="mt-1.5 flex flex-col gap-1 text-[13px] text-ink">
                {plan.folders.map((row) => <li key={row.botId}>{t("importSetup.folderLine", { bot: row.botName, folder: row.folder })}</li>)}
              </ul>
              <p className="mt-1 text-[12px] text-ink-secondary">{t("importSetup.folderNote")}</p>
            </section>
          )}
          {lead && (
            <section>
              <label className="flex items-start gap-2 text-[13px] text-ink">
                <input type="checkbox" className="mt-0.5" checked={leadAuto} disabled={!lead.engineOffers} onChange={(event) => setLeadAuto(event.target.checked)} />
                <span>
                  {t("importSetup.leadAuto", { bot: lead.botName })}
                  <span className="block text-[12px] text-ink-secondary">
                    {lead.engineOffers ? t("importSetup.leadAutoNote") : t("importSetup.leadAutoNoEngine", { bot: lead.botName })}
                  </span>
                </span>
              </label>
            </section>
          )}
        </div>
        {error && <p role="alert" className="mt-3 text-[12px] text-danger">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onDone} disabled={saving}
            className="rounded-xl px-4 py-2 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink">
            {t("importSetup.skip")}
          </button>
          <button type="button" onClick={confirm} disabled={saving}
            className="rounded-xl bg-accent px-4 py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-60">
            {t("importSetup.apply")}
          </button>
        </div>
      </div>
      <LocalComputerAutoWarning
        open={warning}
        onCancel={() => setWarning(false)}
        onConfirm={() => {
          setWarning(false);
          void apply(true);
        }}
      />
    </div>
  );
}
