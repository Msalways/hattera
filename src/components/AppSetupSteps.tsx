// What a person does once at an app that only signs in apps registered with it:
// the steps, the values to fill in there, and the client ID they bring back.
import { useId, useState } from "react";
import { ExternalLink } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import type { AppSetup } from "@/lib/direct-apps";
import { t } from "@/lib/i18n";

import { CopyableValue } from "./CopyableValue";

export function AppSetupSteps({ id, label, setup, savedClientId = "", disabled, onConnect }: {
  id: string;
  /** the app's name */
  label: string;
  setup: AppSetup;
  savedClientId?: string;
  disabled: boolean;
  onConnect: (clientId: string) => void;
}) {
  const inputId = useId();
  const [clientId, setClientId] = useState(savedClientId);
  const [openFailed, setOpenFailed] = useState(false);
  const entered = clientId.trim();
  const [fill, set, paste] = setup.steps;
  return (
    <form
      id={id} data-app-setup
      className="mt-3 rounded-lg bg-raised px-3 py-3 text-[12px] leading-relaxed text-ink-secondary"
      onSubmit={(event) => { event.preventDefault(); if (entered && !disabled) onConnect(entered); }}
    >
      <p>{t("directApp.setup.why", { app: label })}</p>
      <ol className="mt-2 list-decimal space-y-3 ps-4 text-ink">
        <li>
          {t(fill)}
          <dl className="mt-1.5 space-y-1.5">
            {setup.fields.map(([name, value]) => (
              <div key={name}>
                <dt className="text-ink-secondary">{name}</dt>
                <dd><CopyableValue value={value} copyLabel={t("settings.domain.copyField", { field: name })} /></dd>
              </div>
            ))}
          </dl>
          <button
            type="button" className="mt-1.5 inline-flex items-center gap-1.5 text-start text-accent hover:underline"
            onClick={() => { setOpenFailed(false); void openExternalLink(setup.page).catch(() => setOpenFailed(true)); }}
          >
            {t("directApp.setup.open", { app: label })} <ExternalLink size={12} className="shrink-0" aria-hidden="true" />
          </button>
          {openFailed && <p role="alert" className="text-danger">{t("directApp.setup.openFailed")} <span className="select-all break-all">{setup.page}</span></p>}
        </li>
        <li>{t(set)}</li>
        <li>{t(paste)}</li>
      </ol>
      <label htmlFor={inputId} className="mt-3 block text-ink">{t("mcp.oauth.clientId")}</label>
      <input
        id={inputId} type="text" value={clientId} disabled={disabled} onChange={(event) => setClientId(event.target.value)}
        autoComplete="off" spellCheck={false}
        className="mt-1 w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-ink outline-none focus:border-accent"
      />
      <button type="submit" disabled={disabled || !entered} className="mt-2 inline-flex items-center rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-40">
        {t("directApp.setup.save")}
      </button>
    </form>
  );
}
