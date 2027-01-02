// What a person sees while a sign-in is open in their browser: on an app's
// card and on a server's row alike.
import { useId } from "react";
import { Loader2 } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { mcpSignInLink } from "@/lib/mcp-sign-in";
import type { McpConnections } from "@/lib/use-mcp-connections";

export function McpSignInPrompt({ connections, server, label }: {
  connections: McpConnections;
  /** the saved name of the server */
  server: string;
  /** the name to show */
  label: string;
}) {
  // The same app can stand in two sections, so a name alone is not unique.
  const inputId = useId();
  const { signingIn, signInFlow, callbackUrl, callbackError, completingSignIn, setCallbackUrl, setCallbackError, completeSignIn } = connections;
  if (signingIn !== server) return null;
  /** The copy starts first: the page that opens takes the focus it needs. */
  const showCodePage = (code: string, page: string) => {
    setCallbackError(null);
    void copyText(code).then((result) => { if (result !== "copied") setCallbackError(t("mcp.auth.codeCopyFailed")); });
    void openExternalLink(page).catch(() => setCallbackError(t("mcp.auth.openFailed")));
  };
  const pasteBack = (
    <>
      <label className="mt-3 block" htmlFor={inputId}>{t("mcp.auth.callbackUrl")}</label>
      <input id={inputId} data-mcp-callback={server} type="text" value={callbackUrl} disabled={completingSignIn} onChange={(event) => setCallbackUrl(event.target.value)}
        autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:…/mcp-oauth/callback?…"
        className="mt-1 w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-ink outline-none focus:border-accent" />
      <button type="button" disabled={!callbackUrl.trim() || completingSignIn} aria-busy={completingSignIn} onClick={() => void completeSignIn()}
        className="mt-2 inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-2 font-medium text-white disabled:opacity-40">
        {completingSignIn && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
        {t(completingSignIn ? "mcp.auth.completing" : "mcp.auth.complete")}
      </button>
    </>
  );
  return (
    <div className="mt-3 space-y-3 rounded-lg bg-raised px-3 py-3 text-[12px] text-ink-secondary">
      <div role="status" className="flex items-center gap-2">
        <Loader2 size={13} className="animate-spin" /> {signInFlow?.phase === "succeeded" ? t("directApp.loadingTools", { app: label }) : t("mcp.auth.waiting")}
      </div>
      {signInFlow?.userCode && signInFlow.authorizationUrl && (
        <div>
          <p className="leading-relaxed text-ink">{t("mcp.auth.codeHint", { app: label })}</p>
          <p data-mcp-code className="mt-2 select-all font-mono text-[20px] font-semibold tracking-widest text-ink">{signInFlow.userCode}</p>
          <button type="button" onClick={() => showCodePage(signInFlow.userCode!, signInFlow.authorizationUrl!)}
            className="mt-2 inline-flex items-center rounded-lg bg-accent px-3 py-2 font-medium text-white">
            {t("mcp.auth.codeOpen", { app: label })}
          </button>
        </div>
      )}
      {signInFlow?.authorizationUrl && !signInFlow.userCode && mcpSignInLink(signInFlow.authorizationUrl) && (
        <button type="button" onClick={() => void openExternalLink(signInFlow.authorizationUrl!).catch(() => setCallbackError(t("mcp.auth.openFailed")))} className="text-accent hover:underline">
          {t("mcp.auth.openAgain")}
        </button>
      )}
      {signInFlow?.flowId && !signInFlow.userCode && (signInFlow.pasteBack
        // The browser ends on a page on the server's machine: say so up front.
        ? <div>
            <p className="leading-relaxed text-ink">{t("mcp.auth.pasteBackHint")}</p>
            {pasteBack}
          </div>
        : <details>
            <summary className="cursor-pointer font-medium text-ink">{t("mcp.auth.otherComputer")}</summary>
            <p className="mt-2 leading-relaxed">{t("mcp.auth.otherComputerHint")}</p>
            {pasteBack}
          </details>)}
      {callbackError && <p role="alert" className="text-danger">{callbackError}</p>}
    </div>
  );
}
