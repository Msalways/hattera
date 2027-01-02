// An app that Hattera connects to itself (lib/direct-apps.ts), as one row of
// the Apps list: connect, sign in, choose bots, disconnect.
import { useId, useState, type ReactNode } from "react";
import { Check, Info, Loader2 } from "lucide-react";

import { directServerOf, isDirectConnected, needsSetup, savedClientIds, type DirectApp } from "@/lib/direct-apps";
import { t } from "@/lib/i18n";
import { isRemoteMcpListing, type McpConnections } from "@/lib/use-mcp-connections";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";

import { AppSetupSteps } from "./AppSetupSteps";
import { McpServerBots } from "./McpServerBots";
import { McpSignInPrompt } from "./McpSignInPrompt";

export function DirectAppCard({ app, icon, connections, checking = false, otherWay }: {
  app: DirectApp;
  icon: ReactNode;
  connections: McpConnections;
  /** it is not known yet whether this app is connected another way */
  checking?: boolean;
  /** another way to connect this app, where one is set up */
  otherWay?: { label: string; onClick: () => void };
}) {
  const store = useAppSelector((state) => ({ policy: state.config?.managedPolicy, bots: state.bots }), shallowEqual);
  const { dispatch } = useStoreActions();
  const { servers, busy, signingIn, probe, appError } = connections;
  // While enrolled with custom servers off, only approved servers can be added.
  const { policy } = store;
  const restricted = Boolean(policy && !policy.mcp.allowCustom);
  const server = directServerOf(servers?.filter(isRemoteMcpListing) ?? null, app);
  const clientIds = savedClientIds(servers?.filter(isRemoteMcpListing) ?? null, app);
  // Registered for another app that takes the same one: nothing left to do here.
  const shared = needsSetup(app, server) ? clientIds[0] : undefined;
  const connected = Boolean(server && isDirectConnected(server));
  const signingInHere = Boolean(server && signingIn === server.name);
  const loading = servers === null && busy === "load";
  const working = busy === `connect:${app.slug}` || Boolean(server && busy === `signout:${server.name}`);
  const result = server && probe[server.name];
  const failed = appError?.slug === app.slug ? appError.text : result && !result.ok && result.auth !== "required" ? result.error : null;
  const blurb = app.blurbKey ? t(app.blurbKey) : app.blurb;
  const needsSignIn = Boolean(server?.enabled && server.auth === "needs-sign-in" && !signingInHere);
  const description = needsSignIn ? t("mcp.auth.needsSignIn") : blurb;
  // Why Connect cannot be pressed, where the organization decides.
  const blocked = server?.managedBy ? t("policy.mcpBlocked", { organization: server.managedBy })
    : !server && restricted && policy && !policy.mcp.allowlist.length ? t("policy.mcpRestricted", { organization: policy.organizationName }) : null;
  // The steps stay open over a sign-in that fails, and open by themselves when
  // the app refused it: what was entered may be the reason.
  const [stepsChoice, setStepsOpen] = useState<boolean | null>(null);
  const stepsOpen = stepsChoice ?? Boolean(result?.refused && server?.oauth);
  const stepsId = useId();
  const hasSteps = app.setup !== undefined && !connected && !signingInHere && servers !== null;
  const cannotConnect = busy !== null || signingIn !== null || checking || blocked !== null;
  const button = "inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink";
  // the same row as every other app in the Apps list (PluginsPanel)
  return (
    <div data-app-tile={app.slug} data-direct-app className="flex min-w-0 flex-col rounded-xl px-2 py-2 transition-colors hover:bg-raised/40">
      <div className="flex items-center gap-3">
        {icon}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">{app.label}</span>
            {connected && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.connected")} />}
            {hasSteps && (
              <button
                type="button" aria-label={t("directApp.setup.show", { app: app.label })} title={t("directApp.setup.show", { app: app.label })}
                aria-expanded={stepsOpen} aria-controls={stepsOpen ? stepsId : undefined} onClick={() => setStepsOpen(!stepsOpen)}
                className="-my-1 flex size-7 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink"
              >
                <Info size={14} aria-hidden="true" />
              </button>
            )}
          </div>
          <p className="truncate text-[12.5px] leading-[18px] text-ink-secondary" title={description}>{description}</p>
        </div>
        {signingInHere ? (
          <button type="button" onClick={connections.cancelSignIn} className={button}>{t("mcp.auth.cancel")}</button>
        ) : (
          <button
            type="button"
            aria-label={servers === null ? undefined : t(connected ? "directApp.disconnect" : "directApp.connect", { app: app.label })}
            disabled={servers !== null && !connected ? cannotConnect : busy !== null || signingIn !== null}
            onClick={() => {
              if (servers === null) void connections.load();
              else if (connected && server) { setStepsOpen(null); void connections.disconnectApp(app, server); }
              else if (needsSetup(app, server) && shared) void connections.connectApp(app, { clientId: shared, clientSecret: true });
              else if (needsSetup(app, server)) setStepsOpen(true);
              else void connections.connectApp(app);
            }}
            className={`${button} hover:bg-raised-hover disabled:opacity-40`}
          >
            {working ? <Loader2 size={14} className="animate-spin" />
              : loading || (checking && servers !== null && !connected) ? t("connectors.action.checking")
                : servers === null ? t("connectors.action.retry")
                  : t(connected ? "connectors.disconnect" : "connectors.action.connect")}
          </button>
        )}
      </div>
      {/* everything below lines up with the name, past the icon */}
      <div className="ps-[52px]">
        {blocked && <p className="mt-1 text-[12px] text-ink-secondary">{blocked}</p>}
        {failed && <p role="alert" className="mt-1.5 text-[12px] text-danger">{failed}</p>}
        {hasSteps && stepsOpen && app.setup && (
          <AppSetupSteps
            id={stepsId} label={app.setup.provider ?? app.label} setup={app.setup} url={server?.url ?? app.url} savedClientId={shared ?? server?.oauth?.clientId}
            clientIds={clientIds}
            disabled={cannotConnect} onConnect={(client) => void connections.connectApp(app, client)}
          />
        )}
        {server && <McpSignInPrompt connections={connections} server={server.name} label={app.label} />}
        {server?.enabled && !server.managedBy && (
          <McpServerBots
            bots={store.bots ?? []} server={server.name} label={app.label} newBots={server.newBots ?? false}
            onPatch={(botId, patch) => dispatch({ type: "updateBot", botId, patch })}
            onNewBots={(on) => void connections.giveToNewBots(server.name, on, (text) => connections.setAppError({ slug: app.slug, text }))}
          />
        )}
        {app.noticeKey && (
          <details className="mt-1 text-[12px] text-ink-secondary">
            <summary className="cursor-pointer">{t("directApp.access")}</summary>
            <p className="mt-2 leading-relaxed">{t(app.noticeKey)}</p>
            <p className="mt-2 leading-relaxed">{t("directApp.accessHint")}</p>
          </details>
        )}
        {otherWay && !connected && !signingInHere && (
          <button type="button" onClick={otherWay.onClick} className="mt-1 text-[12px] text-ink-secondary underline underline-offset-2 hover:text-ink">{otherWay.label}</button>
        )}
      </div>
    </div>
  );
}
