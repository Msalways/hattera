// The MCP servers of this installation and what can be under way with them: a
// load, a check of the tools, a sign-in in the browser. The Apps page holds one
// of these for all its app cards and its server list, because the same app can
// stand in two sections at once and both have to say the same.
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "@/state/store";
import type { LocaleKey } from "@/locales";
import { openExternalLink } from "./app-links";
import { directAppOf, directServerOf, freeServerName, hasOwnKey, type DirectApp } from "./direct-apps";
import { t } from "./i18n";
import { completeMcpSignIn, runMcpSignIn, type McpSignInStatus } from "./mcp-sign-in";
import { updateMcpServers } from "./mcp-servers";

import type { McpServerListing, RemoteMcpListing } from "../../shared/api/mcp";

export function isRemoteMcpListing(server: McpServerListing): server is McpServerListing & RemoteMcpListing {
  return "url" in server;
}

export interface ProbeResult {
  /** the app refused the sign-in */
  refused?: true;
  ok: boolean;
  tools?: Array<{ name: string; description?: string }>;
  /** how many tools the server advertised, when `tools` shows only the first */
  total?: number;
  error?: string;
  /** the server answered 401 and offers an OAuth sign-in */
  auth?: "required";
}

export interface McpMessage {
  key: LocaleKey;
  params?: Record<string, string | number>;
}

export const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** After a sign-in, list the app's tools once. A failure is one plain
 * line that keeps the test's own reason (a timeout, an HTTP status), which is
 * already safe to show; the card's Connect button is the retry. */
export async function signedInToolsCheck(
  name: string,
  app: string,
  request: (path: string, init?: RequestInit) => Promise<ProbeResult>,
  signal: AbortSignal,
): Promise<ProbeResult> {
  let tested: ProbeResult;
  try {
    tested = await request(`/api/mcp/servers/${name}/test`, { method: "POST", signal });
  } catch (cause) {
    if (signal.aborted) throw cause;
    tested = { ok: false, error: causeText(cause) };
  }
  if (tested.ok) return tested;
  // A proxy's "504 Gateway Timeout" or a browser's "Failed to fetch" has no
  // closing period; add one so the reason does not run into the next sentence.
  const reason = (tested.error ?? "").trim();
  // The sign-in just went through, so "sign in first" is no answer any more: it
  // is a failure like the others, and has to be seen.
  return { ok: false, error: t("directApp.testFailed", { app, reason: reason && !/[.!?]$/.test(reason) ? `${reason}.` : reason }) };
}

/** `idle`: another one is in use, so this one asks nothing of the server. */
export function useMcpConnections({ refreshKey = 0, idle = false }: { refreshKey?: number; idle?: boolean } = {}) {
  const [servers, setServers] = useState<McpServerListing[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | McpMessage | null>(null);
  const [notice, setNotice] = useState<(McpMessage & { stateKey?: LocaleKey }) | null>(null);
  const [probe, setProbe] = useState<Record<string, ProbeResult>>({});
  /** the server whose browser sign-in is open, and how to cancel it */
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [signInFlow, setSignInFlow] = useState<McpSignInStatus | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [callbackError, setCallbackError] = useState<string | null>(null);
  const [completingSignIn, setCompletingSignIn] = useState(false);
  /** what went wrong with one app, said on its card and not above the list */
  const [appError, setAppError] = useState<{ slug: string; text: string } | null>(null);
  const signInAbort = useRef<AbortController | null>(null);
  const signInComplete = useRef<((result: McpSignInStatus) => void) | null>(null);
  const loadGeneration = useRef(0);
  const mounted = useRef(true);

  /** A change is under way: a read that is still out would bring back the old list. */
  const outdateReads = useCallback(() => { loadGeneration.current += 1; setAppError(null); }, []);
  /** Take over the list that came with an answer. */
  const accept = useCallback((result: { servers?: McpServerListing[] }) => {
    setServers(result.servers ?? []);
    updateMcpServers(result.servers ?? []);
  }, []);
  const clearProbe = useCallback((name: string) => setProbe((current) => {
    const next = { ...current };
    delete next[name];
    return next;
  }), []);

  const load = useCallback(() => {
    const generation = ++loadGeneration.current;
    setBusy("load");
    setError(null);
    setAppError(null);
    return api("/api/mcp/servers")
      .then((result) => { if (generation === loadGeneration.current) accept(result); })
      .catch((cause) => { if (generation === loadGeneration.current) setError(causeText(cause)); })
      .finally(() => { if (generation === loadGeneration.current) setBusy(null); });
  }, [accept]);

  useEffect(() => {
    mounted.current = true;
    if (!idle) void load();
    return () => { mounted.current = false; loadGeneration.current += 1; };
  }, [load, refreshKey, idle]);
  useEffect(() => () => signInAbort.current?.abort(), []);

  /** One connection's tools are there: switch it on. */
  const switchOn = async (server: McpServerListing, message: McpMessage) => {
    const enabled = await api(`/api/mcp/servers/${server.name}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
    if (!mounted.current) return;
    accept(enabled);
    setNotice(message);
  };

  const signIn = async (server: McpServerListing) => {
    const app = isRemoteMcpListing(server) ? directAppOf(server) : undefined;
    const controller = new AbortController();
    signInAbort.current = controller;
    setSigningIn(server.name);
    setSignInFlow(null);
    setCallbackUrl("");
    setCallbackError(null);
    setError(null);
    setAppError(null);
    setNotice(null);
    clearProbe(server.name);
    try {
      const result = await runMcpSignIn(server.name, { api, open: openExternalLink, signal: controller.signal, onStarted: (status, complete) => {
        setSignInFlow(status);
        signInComplete.current = complete;
      } });
      if (!mounted.current || controller.signal.aborted) return;
      if (result.phase === "succeeded") {
        if (app) {
          // Connecting a known app switches it on, but only after the sign-in and
          // the list of its tools succeeded. The flow is done: the card now says
          // it is loading tools, not waiting for the browser.
          setSignInFlow({ ...result, flowId: null, authorizationUrl: null });
          const tested = await signedInToolsCheck(server.name, app.label, api, controller.signal);
          if (controller.signal.aborted || !mounted.current) return;
          setProbe((current) => ({ ...current, [server.name]: tested }));
          if (!tested.ok) {
            // On means its tools are there. An app whose sign-in was renewed was on before.
            if (server.enabled) accept(await api(`/api/mcp/servers/${server.name}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) }));
            return;
          }
          await switchOn(server, result.startedOver ? { key: "mcp.auth.startedOver", params: { name: server.name } } : { key: "directApp.connected", params: { app: app.label } });
        } else setNotice({ key: result.startedOver ? "mcp.auth.startedOver" : "mcp.auth.done", params: { name: server.name } });
      } else if (result.phase !== "cancelled") {
        setProbe((current) => ({ ...current, [server.name]: { ok: false, error: result.message || t("mcp.auth.failed"), ...(result.phase === "failed" ? { refused: true as const } : {}) } }));
      }
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) setProbe((current) => ({ ...current, [server.name]: { ok: false, error: causeText(cause) } }));
    } finally {
      if (signInAbort.current === controller) {
        signInAbort.current = null;
        signInComplete.current = null;
        setCompletingSignIn(false);
        setSigningIn(null);
        setSignInFlow(null);
        setCallbackUrl("");
        setCallbackError(null);
        if (mounted.current) void load();
      }
    }
  };

  const completeSignIn = async () => {
    if (!signingIn || !signInFlow?.flowId || completingSignIn) return;
    const controller = signInAbort.current;
    setCompletingSignIn(true);
    setCallbackError(null);
    try {
      const result = await completeMcpSignIn(signingIn, signInFlow.flowId, callbackUrl, api);
      if (signInAbort.current === controller) signInComplete.current?.(result);
    } catch (cause) {
      if (signInAbort.current === controller) setCallbackError(causeText(cause));
    } finally {
      if (signInAbort.current === controller) setCompletingSignIn(false);
    }
  };

  const signOut = async (server: McpServerListing, report: (text: string) => void = setError) => {
    setBusy(`signout:${server.name}`);
    outdateReads();
    setError(null);
    setAppError(null);
    setNotice(null);
    clearProbe(server.name);
    try {
      if (isRemoteMcpListing(server) && directAppOf(server)) {
        accept(await api(`/api/mcp/servers/${server.name}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) }));
      }
      accept(await api(`/api/mcp/servers/${server.name}/sign-out`, { method: "POST" }));
    } catch (cause) {
      report(causeText(cause));
    } finally {
      setBusy(null);
    }
  };

  /** Whether the bots that are made later get a server. */
  const giveToNewBots = async (server: string, newBots: boolean, report: (text: string) => void = setError) => {
    outdateReads();
    setError(null);
    try {
      const result = await api(`/api/mcp/servers/${server}`, { method: "PATCH", body: JSON.stringify({ newBots }) });
      if (mounted.current) accept(result);
    } catch (cause) {
      if (mounted.current) report(causeText(cause));
    }
  };

  /** An app's Connect button: use the server that is there, or add it. With
   * `client` it signs in as the app the person registered (`app.setup`); `true`
   * is the secret that is already saved for that client ID. */
  const connectApp = async (app: DirectApp, client?: { clientId: string; clientSecret?: string | true }) => {
    if (!servers || busy !== null || signingIn !== null) return;
    const existing = directServerOf(servers.filter(isRemoteMcpListing), app);
    // Scopes that the person chose for this registration stay as they are; other
    // ones would also end a sign-in that is there.
    const same = existing?.oauth && existing.oauth.clientId === client?.clientId ? existing : undefined;
    const kept = same && (same.oauth!.scopes?.length || same.auth === "signed-in") ? same.oauth!.scopes : undefined;
    const oauth = app.setup && client ? { ...client, scopes: [...(kept ?? app.setup.scopes)], ...(app.setup.device ? { device: true } : {}) } : undefined;
    const newClient = Boolean(oauth && (existing?.oauth?.clientId !== oauth.clientId || oauth.clientSecret !== undefined));
    if (existing && !newClient && (oauth || !(existing.auth === undefined && hasOwnKey(existing)))) { await signIn(existing); return; }
    setBusy(`connect:${app.slug}`);
    outdateReads();
    setError(null);
    setAppError(null);
    setNotice(null);
    let next: McpServerListing | undefined;
    try {
      if (existing && oauth) {
        // Everything else about the server stays; `true` keeps a saved header.
        const headers = Object.fromEntries(existing.headerKeys.map((key) => [key, true]));
        const result = await api(`/api/mcp/servers/${existing.name}`, { method: "PUT", body: JSON.stringify({ type: existing.type, url: existing.url, headers, oauth, enabled: existing.enabled }) });
        if (!mounted.current) return;
        accept(result);
        next = result.servers?.find((server: McpServerListing) => server.name === existing.name);
      } else if (existing) {
        // A key of the person's own: nothing to sign in to, unless the app says so.
        clearProbe(existing.name);
        const tested: ProbeResult = await api(`/api/mcp/servers/${existing.name}/test`, { method: "POST" });
        if (!mounted.current) return;
        if (tested.ok) await switchOn(existing, { key: "directApp.connected", params: { app: app.label } });
        else if (tested.auth === "required") next = existing;
        else setAppError({ slug: app.slug, text: tested.error || t("mcp.auth.failed") });
      } else {
        const name = freeServerName(servers, app.slug);
        const result = await api("/api/mcp/servers", { method: "POST", body: JSON.stringify({ name, type: "http", url: app.url, enabled: false, bots: "all", ...(oauth ? { oauth } : {}) }) });
        if (!mounted.current) return;
        accept(result);
        next = result.servers?.find((server: McpServerListing) => server.name === name && isRemoteMcpListing(server) && directAppOf(server)?.slug === app.slug);
        if (!next) throw new Error(t("directApp.setupFailed", { app: app.label }));
      }
    } catch (cause) {
      if (mounted.current) setAppError({ slug: app.slug, text: causeText(cause) });
    } finally { if (mounted.current) setBusy(null); }
    if (next && mounted.current) await signIn(next);
  };

  const disconnectApp = async (app: DirectApp, server: McpServerListing) =>
    signOut(server, (text) => setAppError({ slug: app.slug, text }));

  return {
    servers, busy, error, notice, probe, signingIn, signInFlow, callbackUrl, callbackError, completingSignIn, appError,
    setBusy, setError, setNotice, setProbe, setCallbackUrl, setCallbackError, setAppError,
    accept, clearProbe, outdateReads, loadGeneration, load, signIn, signOut, completeSignIn, connectApp, disconnectApp, giveToNewBots,
    cancelSignIn: () => signInAbort.current?.abort(),
  };
}

export type McpConnections = ReturnType<typeof useMcpConnections>;
