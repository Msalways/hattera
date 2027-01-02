// What a person does once at an app that only signs in apps registered with it:
// the steps, the values to fill in there, and the client ID they bring back.
import { useId, useState } from "react";
import { ExternalLink } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { setupFields, type AppSetup } from "@/lib/direct-apps";
import { t } from "@/lib/i18n";

import { CopyableValue } from "./CopyableValue";

export function AppSetupSteps({ id, label, setup, url, savedClientId = "", clientIds, disabled, onConnect }: {
  id: string;
  /** whose page it is */
  label: string;
  setup: AppSetup;
  /** the address of the server to sign in to */
  url: string;
  savedClientId?: string;
  /** the client IDs whose secret is saved already */
  clientIds: readonly string[];
  disabled: boolean;
  onConnect: (client: { clientId: string; clientSecret?: string | true }) => void;
}) {
  const inputId = useId();
  const [typed, setTyped] = useState<string | null>(null);
  const clientId = typed ?? savedClientId;
  const [openFailed, setOpenFailed] = useState(false);
  const [secret, setSecret] = useState("");
  const secretId = useId();
  const entered = clientId.trim();
  // A secret belongs to one client ID: another ID needs its own.
  const keepsSecret = clientIds.includes(entered);
  const ready = entered !== "" && !disabled && (!setup.secret || secret.trim() !== "" || keepsSecret);
  const client = { clientId: entered, ...(setup.secret ? { clientSecret: secret.trim() || (true as const) } : {}) };
  const fields = setupFields(setup, url);
  const [first, ...others] = setup.steps;
  return (
    <form
      id={id} data-app-setup
      className="mt-3 rounded-lg bg-raised px-3 py-3 text-[12px] leading-relaxed text-ink-secondary"
      onSubmit={(event) => { event.preventDefault(); if (ready) onConnect(client); }}
    >
      <p>{t("directApp.setup.why", { app: label })}</p>
      <ol className="mt-2 list-decimal space-y-3 ps-4 text-ink">
        <li>
          {t(first!)}
          {fields.length > 0 && <dl className="mt-1.5 space-y-1.5">
            {fields.map(([name, value]) => (
              <div key={name}>
                <dt className="text-ink-secondary">{name}</dt>
                <dd><CopyableValue value={value} copyLabel={t("settings.domain.copyField", { field: name })} /></dd>
              </div>
            ))}
          </dl>}
          <button
            type="button" className="mt-1.5 inline-flex items-center gap-1.5 text-start text-accent hover:underline"
            onClick={() => { setOpenFailed(false); void openExternalLink(setup.page).catch(() => setOpenFailed(true)); }}
          >
            {t("directApp.setup.open", { app: label })} <ExternalLink size={12} className="shrink-0" aria-hidden="true" />
          </button>
          {openFailed && <p role="alert" className="text-danger">{t("directApp.setup.openFailed")} <span className="select-all break-all">{setup.page}</span></p>}
        </li>
        {others.map((step) => <li key={step}>{t(step)}</li>)}
      </ol>
      <label htmlFor={inputId} className="mt-3 block text-ink">{t("mcp.oauth.clientId")}</label>
      <input
        id={inputId} type="text" value={clientId} disabled={disabled} onChange={(event) => setTyped(event.target.value)}
        autoComplete="off" spellCheck={false}
        className="mt-1 w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-ink outline-none focus:border-accent"
      />
      {setup.secret && (
        <>
          <label htmlFor={secretId} className="mt-2 block text-ink">{t("mcp.oauth.clientSecret")}</label>
          <input
            id={secretId} type="password" value={secret} disabled={disabled} onChange={(event) => setSecret(event.target.value)}
            autoComplete="off" spellCheck={false} placeholder={keepsSecret ? t("mcp.oauth.secretSaved") : undefined}
            className="mt-1 w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-ink outline-none focus:border-accent"
          />
        </>
      )}
      <button type="submit" disabled={!ready} className="mt-2 inline-flex items-center rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-40">
        {t("directApp.setup.save")}
      </button>
    </form>
  );
}
