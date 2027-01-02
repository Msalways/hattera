import { useState } from "react";
import { Loader2 } from "lucide-react";
import { api, type InstanceInfo } from "@/state/store";
import { t } from "@/lib/i18n";
import { useStoreActions } from "@/state/app-store";
import { PROVIDER_ACCESS, type ProviderAccessField, type ProviderAccessRoute } from "../../shared/provider-access";

const FIELD_LABEL = {
  token: "engineAccess.field.token", key: "engineAccess.field.key", project: "engineAccess.field.project",
  location: "engineAccess.field.location", resource: "engineAccess.field.resource", profile: "engineAccess.field.profile",
  region: "engineAccess.field.region", credentialsFile: "engineAccess.field.credentialsFile", model: "engineAccess.field.model", url: "engineAccess.field.url",
} as const satisfies Record<ProviderAccessField["id"], string>;
const ROUTE_TEXT = {
  token: { name: "engineAccess.route.token", help: "engineAccess.help.token" },
  key: { name: "engineAccess.route.key", help: "engineAccess.help.key" },
  bedrock: { name: "engineAccess.route.bedrock", help: "engineAccess.help.bedrock" },
  vertex: { name: "engineAccess.route.vertex", help: "engineAccess.help.vertex" },
  foundry: { name: "engineAccess.route.foundry", help: "engineAccess.help.foundry" },
} as const satisfies Record<ProviderAccessRoute["id"], { name: string; help: string }>;

/** An engine's other ways in: a token, a key or a company's cloud. What is
 * secret is only ever sent, never shown again. */
export function ProviderAccess({ instance }: { instance: InstanceInfo }) {
  const { dispatch, refreshModels } = useStoreActions();
  const routes = PROVIDER_ACCESS[instance.driverKind] ?? [];
  const current = instance.accountSetup?.access;
  const [routeId, setRouteId] = useState<ProviderAccessRoute["id"] | undefined>(current?.route ?? routes[0]?.id);
  const [values, setValues] = useState<Partial<Record<ProviderAccessField["id"], string>>>(current?.values ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<"saved" | "removed" | null>(null);
  const route = routes.find((candidate) => candidate.id === routeId);
  if (!current || !route) return null;
  const save = async (body: { route: ProviderAccessRoute["id"] | null; values?: Record<string, string> }) => {
    setBusy(true); setError(null); setDone(null);
    try {
      const result = await api<{ instances: InstanceInfo[] }>(`/api/instances/${encodeURIComponent(instance.instanceId)}/access`, { method: "POST", body: JSON.stringify(body) });
      setValues((old) => Object.fromEntries(Object.entries(old).filter(([id]) => !route.fields.find((field) => field.id === id)?.secret)));
      setDone(body.route ? "saved" : "removed");
      dispatch({ type: "instances", instances: result.instances });
      await refreshModels(instance.instanceId);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("engineSetup.account.failed")); }
    finally { setBusy(false); }
  };
  const input = "mt-1 w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent";
  const missing = route.fields.some((field) => !field.optional && !values[field.id]?.trim());
  return <form data-provider-access={route.id} className="mt-3 space-y-3" onSubmit={(event) => {
    event.preventDefault();
    void save({ route: route.id, values: Object.fromEntries(route.fields.flatMap((field) => values[field.id]?.trim() ? [[field.id, values[field.id]!.trim()]] : [])) });
  }}>
    {current.route && <p className="text-[12px] text-ink-secondary">{t("engineAccess.inUse", { way: t(ROUTE_TEXT[current.route].name) })}</p>}
    {routes.length > 1 && <label className="block text-[12px] text-ink-secondary">{t("engineAccess.choose")}
      <select value={route.id} onChange={(event) => { setRouteId(event.target.value as ProviderAccessRoute["id"]); setValues({}); setDone(null); setError(null); }} className={input}>
        {routes.map((candidate) => <option key={candidate.id} value={candidate.id}>{t(ROUTE_TEXT[candidate.id].name)}</option>)}
      </select></label>}
    <p className="text-[12px] leading-relaxed text-ink-secondary">{t(ROUTE_TEXT[route.id].help, { name: instance.displayName })}</p>
    {route.fields.map((field) => <label key={`${route.id}:${field.id}`} className="block text-[12px] text-ink-secondary">
      {t(FIELD_LABEL[field.id])}{field.optional && ` (${t("customProvider.keyOptional")})`}
      <input type={field.secret ? "password" : "text"} autoComplete="off" spellCheck={false} required={!field.optional} placeholder={field.fallback}
        value={values[field.id] ?? ""} onChange={(event) => setValues((old) => ({ ...old, [field.id]: event.target.value }))} className={input} />
    </label>)}
    <button type="submit" disabled={busy || missing} className="flex w-full items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-[13px] font-semibold text-accent-ink disabled:opacity-50">
      {busy && <Loader2 size={14} className="animate-spin" />}{t(busy ? "engineSetup.account.saving" : "engineSetup.account.save")}</button>
    {current.route && <button type="button" disabled={busy} onClick={() => void save({ route: null })} className="w-full rounded-lg bg-raised px-3 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-50">{t("engineAccess.remove")}</button>}
    {done && <p role="status" className="text-[12px] text-success">{t(done === "saved" ? "engineSetup.account.saved" : "engineAccess.removed")}</p>}
    {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
  </form>;
}
