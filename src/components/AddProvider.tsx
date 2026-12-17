// Settings, Engines: "Add provider", for the owner's own providers of every
// kind (an OpenAI-compatible API, an Anthropic-compatible API, or their own
// CLI agent over ACP), and the same form to edit or remove one later. Every
// secret is write-only: a saved one shows only as stored, and leaving it
// empty keeps it.
import { useState, type ChangeEvent } from "react";
import { Loader2, Plus, TriangleAlert, X } from "lucide-react";

import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useStoreActions } from "@/state/app-store";
import type { InstanceInfo } from "@/state/store";
import { instanceRoutes } from "../../shared/api/instances";
import {
  checkProviderUrl,
  type CustomProviderInput,
  type CustomProviderKind,
  type CustomProviderSettings,
  type CustomProviderTestResult,
} from "../../shared/custom-provider";
import {
  PROVIDER_ICON_LABELS,
  PROVIDER_ICON_MAX_BYTES,
  PROVIDER_ICON_MAX_DIMENSION,
  PROVIDER_ICON_MEDIA_TYPES,
  PROVIDER_ICON_PRESETS,
  providerIconError,
  type ProviderIcon,
  type ProviderIconPreset,
} from "../../shared/provider-icon";
import { ConfirmDialog } from "./ConfirmDialog";

const field = "mt-1 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent disabled:opacity-50";
const label = "block text-[12px] text-ink-secondary";

const KIND_KEYS: Record<CustomProviderKind, { title: LocaleKey; body: LocaleKey }> = {
  "chat-completions": { title: "customProvider.kind.chatCompletions", body: "customProvider.kind.chatCompletionsBody" },
  messages: { title: "customProvider.kind.messages", body: "customProvider.kind.messagesBody" },
  acp: { title: "customProvider.kind.acp", body: "customProvider.kind.acpBody" },
};

type Tri = "" | "yes" | "no";
interface ModelRow { id: string; context: string; maxOutput: string; tools: Tri; images: Tri; input: string; output: string }
interface Pair { name: string; value: string; stored: boolean }

interface FormState {
  kind: CustomProviderKind;
  displayName: string;
  /** A preset, none, or `custom`: an uploaded image (`upload` when chosen
   * in this form and not yet saved, else the provider's saved one). */
  icon: ProviderIconPreset | "" | "custom";
  upload: string | null;
  url: string;
  allowInsecureHttp: boolean;
  key: string;
  hasKey: boolean;
  removeKey: boolean;
  scheme: "bearer" | "header" | "none";
  authHeader: string;
  headers: Pair[];
  listModels: boolean;
  models: ModelRow[];
  command: string;
  args: string;
  cwdMode: "thread" | "fixed";
  cwdPath: string;
  env: Pair[];
  versionCommand: string;
  versionArgs: string;
}

const tri = (value: boolean | undefined): Tri => (value === undefined ? "" : value ? "yes" : "no");
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

export function initialState(kind: CustomProviderKind, saved?: CustomProviderSettings, savedIcon?: ProviderIcon): FormState {
  const base: FormState = {
    kind, displayName: saved?.displayName ?? "", icon: savedIcon?.kind === "custom" ? "custom" : saved?.icon?.preset ?? "", upload: null,
    url: "", allowInsecureHttp: false, key: "", hasKey: false, removeKey: false,
    scheme: kind === "messages" ? "header" : "bearer", authHeader: kind === "messages" ? "x-api-key" : "",
    headers: [], listModels: true, models: [],
    command: "", args: "", cwdMode: "thread", cwdPath: "", env: [], versionCommand: "", versionArgs: "",
  };
  if (!saved) return base;
  if (saved.kind === "acp") {
    return { ...base, command: saved.command, args: saved.args.join("\n"), cwdMode: saved.cwd.mode, cwdPath: saved.cwd.mode === "fixed" ? saved.cwd.path : "",
      env: saved.env.map((entry) => ({ name: entry.name, value: "", stored: entry.stored })),
      versionCommand: saved.version?.command ?? "", versionArgs: saved.version?.args.join("\n") ?? "" };
  }
  return { ...base, url: saved.url, allowInsecureHttp: saved.insecure, hasKey: saved.hasKey,
    scheme: saved.auth.scheme, authHeader: saved.auth.scheme === "header" ? saved.auth.header : "",
    headers: saved.headers.map((header) => ({ name: header.name, value: "", stored: header.stored })),
    listModels: saved.listModels,
    models: saved.models.map((model) => ({ id: model.id, context: model.contextWindow?.toString() ?? "", maxOutput: model.maxOutputTokens?.toString() ?? "", tools: tri(model.tools), images: tri(model.images),
      input: model.price?.input.toString() ?? "", output: model.price?.output.toString() ?? "" })) };
}

/** The request the form describes. A secret left empty on an edit is sent
 * without a value, which keeps the stored one. An uploaded image is not in
 * it: it goes through the icon route (iconUpload), and its absence here
 * keeps the one saved. */
export function inputOf(form: FormState): CustomProviderInput {
  const common = { displayName: form.displayName.trim(),
    ...(form.icon === "custom" ? {} : { icon: form.icon ? { kind: "preset" as const, preset: form.icon } : null }) };
  const secrets = (pairs: Pair[]) => pairs.filter((pair) => pair.name.trim()).map((pair) => ({ name: pair.name.trim(), ...(pair.value || !pair.stored ? { value: pair.value } : {}) }));
  if (form.kind === "acp") {
    return { kind: "acp", ...common, command: form.command.trim(), args: lines(form.args),
      cwd: form.cwdMode === "fixed" ? { mode: "fixed", path: form.cwdPath.trim() } : { mode: "thread" },
      env: secrets(form.env),
      ...(form.versionCommand.trim() ? { version: { command: form.versionCommand.trim(), args: lines(form.versionArgs) } } : {}) };
  }
  const number = (text: string) => (text.trim() === "" ? undefined : Number(text));
  const flag = (value: Tri) => (value === "" ? undefined : value === "yes");
  return {
    kind: form.kind, ...common, url: form.url.trim(), allowInsecureHttp: form.allowInsecureHttp,
    ...(form.removeKey ? { key: "" } : form.key || !form.hasKey ? { key: form.key.trim() } : {}),
    auth: form.scheme === "header" ? { scheme: "header", header: form.authHeader.trim() } : { scheme: form.scheme },
    headers: secrets(form.headers),
    listModels: form.listModels,
    models: form.models.filter((model) => model.id.trim()).map((model) => {
      const contextWindow = number(model.context), maxOutputTokens = number(model.maxOutput), input = number(model.input), output = number(model.output);
      const tools = flag(model.tools), images = flag(model.images);
      return { id: model.id.trim(), ...(contextWindow !== undefined ? { contextWindow } : {}), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}), ...(tools !== undefined ? { tools } : {}),
        ...(images !== undefined ? { images } : {}), ...(input !== undefined || output !== undefined ? { price: { input: input ?? 0, output: output ?? 0 } } : {}) };
    }),
  };
}

type ImageSize = { width: number; height: number };

function decodedSize(dataUrl: string): Promise<ImageSize> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onerror = () => reject(new Error(t("engines.icon.decodeError")));
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.src = dataUrl;
  });
}

/** A chosen file as a provider icon, checked by the same rules the icon
 * route applies (shared/provider-icon.ts), then by the browser decoding it. */
export async function providerIconFromFile(file: Pick<File, "type" | "size" | "arrayBuffer">, decode: (dataUrl: string) => Promise<ImageSize> = decodedSize): Promise<ProviderIcon> {
  if (!(PROVIDER_ICON_MEDIA_TYPES as readonly string[]).includes(file.type)) throw new Error(t("engines.icon.formatError"));
  if (file.size > PROVIDER_ICON_MAX_BYTES) throw new Error(t("engines.icon.sizeError"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  const icon = { kind: "custom", dataUrl: `data:${file.type};base64,${btoa(binary)}` } as const;
  if (providerIconError(icon)) throw new Error(t("engines.icon.invalidError", { dimension: PROVIDER_ICON_MAX_DIMENSION }));
  const size = await decode(icon.dataUrl);
  if (size.width < 1 || size.height < 1 || size.width > PROVIDER_ICON_MAX_DIMENSION || size.height > PROVIDER_ICON_MAX_DIMENSION) {
    throw new Error(t("engines.icon.dimensionError", { dimension: PROVIDER_ICON_MAX_DIMENSION }));
  }
  return icon;
}

/** The image to send through the icon route once the provider is saved,
 * when one was chosen in this form. */
export function iconUpload(form: FormState): ProviderIcon | null {
  return form.icon === "custom" && form.upload ? { kind: "custom", dataUrl: form.upload } : null;
}

function PairRows({ pairs, onChange, nameLabel, disabled }: { pairs: Pair[]; onChange: (pairs: Pair[]) => void; nameLabel: LocaleKey; disabled: boolean }) {
  return <div className="space-y-2">
    {pairs.map((pair, index) => <div key={index} className="flex items-center gap-2">
      <input aria-label={t(nameLabel)} placeholder={t(nameLabel)} value={pair.name} disabled={disabled} className={field + " mt-0 font-mono"}
        onChange={(event) => onChange(pairs.map((one, at) => (at === index ? { ...one, name: event.target.value, stored: false } : one)))} />
      <input aria-label={t("customProvider.value")} type="password" autoComplete="off" value={pair.value} disabled={disabled} className={field + " mt-0"}
        placeholder={pair.stored ? t("customProvider.storedKeep") : t("customProvider.value")}
        onChange={(event) => onChange(pairs.map((one, at) => (at === index ? { ...one, value: event.target.value } : one)))} />
      <button type="button" aria-label={t("customProvider.removeRow")} disabled={disabled} onClick={() => onChange(pairs.filter((_, at) => at !== index))}
        className="shrink-0 text-ink-secondary hover:text-ink"><X size={14} /></button>
    </div>)}
    <button type="button" disabled={disabled} onClick={() => onChange([...pairs, { name: "", value: "", stored: false }])} className="ui-button flex items-center gap-1.5"><Plus size={13} />{t("customProvider.addRow")}</button>
  </div>;
}

function TestResult({ result }: { result: CustomProviderTestResult }) {
  if (!result.ok) return <p role="alert" className="text-[12px] text-danger">{result.error}</p>;
  if (result.kind === "acp") {
    return <p role="status" className="text-[12px] text-success">{t("customProvider.test.launched", {
      agent: result.agent.name ?? t("customProvider.test.unnamed"), version: result.agent.version ?? "?", protocol: result.protocolVersion ?? "?" })}</p>;
  }
  return <p role="status" className="text-[12px] text-success">{t("customProvider.test.connected", { count: result.models.length })}</p>;
}

/** The form for a new provider (no `instance`) or a saved one. */
export function ProviderForm({ kind, instance, onDone }: { kind: CustomProviderKind; instance?: InstanceInfo; onDone: () => void }) {
  const { dispatch } = useStoreActions();
  const [form, setForm] = useState(() => initialState(kind, instance?.customProvider, instance?.icon));
  /** The provider this form created, when its icon upload then failed: a
   * second Save edits it instead of adding another. */
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<"" | "save" | "test" | "remove">("");
  const [error, setError] = useState("");
  const [tested, setTested] = useState<CustomProviderTestResult | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = (patch: Partial<FormState>) => { setForm((current) => ({ ...current, ...patch })); setTested(null); };
  const disabled = busy !== "";
  const api = form.kind !== "acp";
  const url = api && form.url.trim() ? checkProviderUrl(form.url) : null;
  const failure = (cause: unknown) => setError(cause instanceof Error ? cause.message : t("customProvider.failed"));
  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    setError("");
    void providerIconFromFile(file)
      .then((icon) => { if (icon.kind === "custom") set({ icon: "custom", upload: icon.dataUrl }); }, failure)
      .finally(() => { input.value = ""; });
  };
  /** Output caps the provider stated, by model ("learned from the provider"). */
  const saved = instance?.customProvider;
  const learned = new Map(saved && saved.kind !== "acp" ? (saved.learned ?? []).map((fact) => [fact.id, fact.maxOutputTokens]) : []);
  const unlisted = [...learned].filter(([id]) => !form.models.some((model) => model.id.trim() === id));
  const preview = form.icon === "custom" ? form.upload ?? (instance?.icon?.kind === "custom" ? instance.icon.dataUrl : null) : null;

  const save = async () => {
    setBusy("save"); setError("");
    try {
      const body = inputOf(form);
      const existing = instance?.instanceId ?? createdId;
      const saved = existing
        ? await request(instanceRoutes.updateCustomProvider, { params: { instanceId: existing }, body })
        : await request(instanceRoutes.createCustomProvider, { body });
      dispatch({ type: "instances", instances: saved.instances as InstanceInfo[] });
      const icon = iconUpload(form);
      if (icon) {
        setCreatedId(saved.instanceId);
        // The same route and checks as every instance's own icon.
        const withIcon = await request(instanceRoutes.setIcon, { params: { instanceId: saved.instanceId }, body: { icon } });
        dispatch({ type: "instances", instances: withIcon.instances as InstanceInfo[] });
      }
      onDone();
    } catch (cause) { failure(cause); } finally { setBusy(""); }
  };
  const test = async () => {
    setBusy("test"); setError(""); setTested(null);
    try {
      const { result } = await request(instanceRoutes.testCustomProvider, { body: { provider: inputOf(form), ...(instance ? { instanceId: instance.instanceId } : {}) }, timeoutMs: 30_000 });
      setTested(result);
    } catch (cause) { failure(cause); } finally { setBusy(""); }
  };
  const remove = async () => {
    if (!instance) return;
    setBusy("remove"); setError(""); setConfirmRemove(false);
    try {
      const result = await request(instanceRoutes.removeCustomProvider, { params: { instanceId: instance.instanceId } });
      dispatch({ type: "instances", instances: result.instances as InstanceInfo[] });
      onDone();
    } catch (cause) { failure(cause); } finally { setBusy(""); }
  };
  const fetchedModels = tested?.ok && tested.kind !== "acp" ? tested.models.filter((id) => !form.models.some((model) => model.id === id)) : [];

  return <form data-custom-provider-form={form.kind} className="space-y-3 rounded-xl bg-inset p-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className={label}>{t("customProvider.name")}<input required maxLength={80} value={form.displayName} disabled={disabled} onChange={(event) => set({ displayName: event.target.value })} className={field} /></label>
      <div className={label}>
        <label>{t("customProvider.icon")}<select value={form.icon} disabled={disabled} onChange={(event) => set({ icon: event.target.value as FormState["icon"], upload: null })} className={field}>
          <option value="">{t("customProvider.iconNone")}</option>
          {preview && <option value="custom">{t("engines.icon.custom")}</option>}
          {PROVIDER_ICON_PRESETS.map((preset) => <option key={preset} value={preset}>{PROVIDER_ICON_LABELS[preset]}</option>)}
        </select></label>
        <div className="mt-1.5 flex items-center gap-2">
          {preview && <img data-provider-icon-preview src={preview} alt="" width={20} height={20} className="size-5 shrink-0 rounded object-contain" />}
          <input type="file" accept={PROVIDER_ICON_MEDIA_TYPES.join(",")} disabled={disabled} onChange={chooseFile}
            aria-label={t("customProvider.iconUpload")}
            className="block w-full text-[11px] text-ink-secondary file:mr-2 file:rounded-lg file:border-0 file:bg-control file:px-2.5 file:py-1.5 file:text-[11px] file:font-medium file:text-ink hover:file:bg-raised-hover disabled:opacity-50" />
        </div>
        <p className="mt-1 text-[11px] leading-relaxed">{t("customProvider.iconHelp")}</p>
      </div>
    </div>

    {api ? <>
      <label className={label}>{t("customProvider.url")}<input required value={form.url} disabled={disabled} placeholder={form.kind === "messages" ? "https://gateway.example.com/anthropic" : "https://api.example.com/v1"}
        onChange={(event) => set({ url: event.target.value, allowInsecureHttp: false })} className={field + " font-mono"} /></label>
      {url && !url.ok && <p role="alert" className="text-[12px] text-danger">{t(url.error === "public-http" ? "customProvider.url.publicHttp" : url.error === "credentials" ? "customProvider.url.credentials" : "customProvider.url.invalid")}</p>}
      {url?.ok && url.needsConsent && <div data-insecure-warning className="space-y-2 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12px] leading-relaxed text-warning">
        <p className="flex gap-1.5"><TriangleAlert size={13} className="mt-0.5 shrink-0" />{t("customProvider.url.insecureWarning")}</p>
        <label className="flex items-center gap-2 text-ink"><input type="checkbox" checked={form.allowInsecureHttp} disabled={disabled} onChange={(event) => set({ allowInsecureHttp: event.target.checked })} />{t("customProvider.url.insecureConfirm")}</label>
      </div>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>{t("customProvider.auth")}<select value={form.scheme} disabled={disabled} onChange={(event) => set({ scheme: event.target.value as FormState["scheme"] })} className={field}>
          <option value="bearer">{t("customProvider.auth.bearer")}</option>
          <option value="header">{t("customProvider.auth.header")}</option>
          <option value="none">{t("customProvider.auth.none")}</option>
        </select></label>
        {form.scheme === "header" && <label className={label}>{t("customProvider.auth.headerName")}<input required value={form.authHeader} disabled={disabled} placeholder="api-key" onChange={(event) => set({ authHeader: event.target.value })} className={field + " font-mono"} /></label>}
      </div>
      {form.scheme !== "none" && <label className={label}>{t("customProvider.key")}<input type="password" autoComplete="off" value={form.key} disabled={disabled || form.removeKey}
        placeholder={form.hasKey ? t("customProvider.storedKeep") : t("customProvider.keyOptional")} onChange={(event) => set({ key: event.target.value })} className={field} /></label>}
      {form.hasKey && <label className="flex items-center gap-2 text-[12px] text-ink-secondary"><input type="checkbox" checked={form.removeKey} disabled={disabled} onChange={(event) => set({ removeKey: event.target.checked, key: "" })} />{t("customProvider.removeKey")}</label>}
      <fieldset className="space-y-2"><legend className="text-[12px] text-ink-secondary">{t("customProvider.headers")}</legend>
        <PairRows pairs={form.headers} onChange={(headers) => set({ headers })} nameLabel="customProvider.headerName" disabled={disabled} /></fieldset>
      <fieldset className="space-y-2"><legend className="text-[12px] text-ink-secondary">{t("customProvider.models")}</legend>
        <label className="flex items-center gap-2 text-[12px] text-ink-secondary"><input type="checkbox" checked={form.listModels} disabled={disabled} onChange={(event) => set({ listModels: event.target.checked })} />{t("customProvider.listModels")}</label>
        <p className="text-[12px] leading-relaxed text-ink-secondary">{t("customProvider.modelsHint")}</p>
        {unlisted.map(([id, tokens]) => <p key={id} data-learned-output={id} className="text-[12px] text-ink-secondary">
          <span className="font-mono">{id}</span>: {t("customProvider.model.learned", { tokens })}</p>)}
        {form.models.map((model, index) => {
          const update = (patch: Partial<ModelRow>) => set({ models: form.models.map((one, at) => (at === index ? { ...one, ...patch } : one)) });
          const triSelect = (value: Tri, name: LocaleKey, onChange: (value: Tri) => void) => <label className={label}>{t(name)}<select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value as Tri)} className={field}>
            <option value="">{t("customProvider.model.unknown")}</option><option value="yes">{t("customProvider.model.yes")}</option><option value="no">{t("customProvider.model.no")}</option>
          </select></label>;
          return <div key={index} data-owner-model className="grid gap-2 rounded-lg border border-hairline/40 p-2 sm:grid-cols-3">
            <label className={label + " sm:col-span-2"}>{t("customProvider.model.id")}<input required value={model.id} disabled={disabled} onChange={(event) => update({ id: event.target.value })} className={field + " font-mono"} /></label>
            <label className={label}>{t("customProvider.model.context")}<input inputMode="numeric" pattern="[0-9]*" value={model.context} disabled={disabled} onChange={(event) => update({ context: event.target.value })} className={field} /></label>
            <label className={label}>{t("customProvider.model.maxOutput")}<input inputMode="numeric" pattern="[0-9]*" value={model.maxOutput} disabled={disabled}
              placeholder={learned.has(model.id.trim()) ? String(learned.get(model.id.trim())) : undefined} onChange={(event) => update({ maxOutput: event.target.value })} className={field} />
              {learned.has(model.id.trim()) && <span data-learned-output={model.id.trim()} className="mt-0.5 block text-[11px]">{t("customProvider.model.learned", { tokens: learned.get(model.id.trim())! })}</span>}</label>
            {triSelect(model.tools, "customProvider.model.tools", (tools) => update({ tools }))}
            {triSelect(model.images, "customProvider.model.images", (images) => update({ images }))}
            <label className={label}>{t("customProvider.model.input")}<input inputMode="decimal" value={model.input} disabled={disabled} onChange={(event) => update({ input: event.target.value })} className={field} /></label>
            <label className={label}>{t("customProvider.model.output")}<input inputMode="decimal" value={model.output} disabled={disabled} onChange={(event) => update({ output: event.target.value })} className={field} /></label>
            <div className="flex items-end justify-end"><button type="button" disabled={disabled} onClick={() => set({ models: form.models.filter((_, at) => at !== index) })} className="ui-button">{t("customProvider.removeRow")}</button></div>
          </div>;
        })}
        <button type="button" disabled={disabled} onClick={() => set({ models: [...form.models, { id: "", context: "", maxOutput: "", tools: "", images: "", input: "", output: "" }] })} className="ui-button flex items-center gap-1.5"><Plus size={13} />{t("customProvider.addModel")}</button>
      </fieldset>
    </> : <>
      <label className={label}>{t("customProvider.command")}<input required value={form.command} disabled={disabled} placeholder="my-agent" onChange={(event) => set({ command: event.target.value })} className={field + " font-mono"} /></label>
      <label className={label}>{t("customProvider.args")}<textarea rows={2} value={form.args} disabled={disabled} placeholder="acp" onChange={(event) => set({ args: event.target.value })} className={field + " font-mono"} /></label>
      <fieldset className="space-y-1 text-[12px] text-ink-secondary"><legend>{t("customProvider.cwd")}</legend>
        <label className="flex items-center gap-2"><input type="radio" checked={form.cwdMode === "thread"} disabled={disabled} onChange={() => set({ cwdMode: "thread" })} />{t("customProvider.cwd.thread")}</label>
        <label className="flex items-center gap-2"><input type="radio" checked={form.cwdMode === "fixed"} disabled={disabled} onChange={() => set({ cwdMode: "fixed" })} />{t("customProvider.cwd.fixed")}</label>
        {form.cwdMode === "fixed" && <input required aria-label={t("customProvider.cwd.fixed")} value={form.cwdPath} disabled={disabled} placeholder="/home/me/work" onChange={(event) => set({ cwdPath: event.target.value })} className={field + " font-mono"} />}
      </fieldset>
      <fieldset className="space-y-2"><legend className="text-[12px] text-ink-secondary">{t("customProvider.env")}</legend>
        <PairRows pairs={form.env} onChange={(env) => set({ env })} nameLabel="customProvider.envName" disabled={disabled} /></fieldset>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>{t("customProvider.version")}<input value={form.versionCommand} disabled={disabled} placeholder="my-agent" onChange={(event) => set({ versionCommand: event.target.value })} className={field + " font-mono"} /></label>
        <label className={label}>{t("customProvider.versionArgs")}<textarea rows={1} value={form.versionArgs} disabled={disabled} placeholder="--version" onChange={(event) => set({ versionArgs: event.target.value })} className={field + " font-mono"} /></label>
      </div>
      <p className="text-[12px] leading-relaxed text-ink-secondary">{t("customProvider.versionHint")}</p>
    </>}

    {tested && <TestResult result={tested} />}
    {fetchedModels.length > 0 && <button type="button" className="ui-button" disabled={disabled}
      onClick={() => set({ models: [...form.models, ...fetchedModels.map((id) => ({ id, context: "", maxOutput: "", tools: "" as Tri, images: "" as Tri, input: "", output: "" }))] })}>
      {t("customProvider.useFetched", { count: fetchedModels.length })}</button>}
    {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex gap-2">
        <button type="button" disabled={disabled} onClick={() => void test()} className="ui-button flex items-center gap-1.5">{busy === "test" && <Loader2 size={13} className="animate-spin" />}{t(api ? "customProvider.testConnection" : "customProvider.testLaunch")}</button>
        {instance && <button type="button" disabled={disabled} onClick={() => setConfirmRemove(true)} className="text-[12px] text-danger disabled:opacity-50">{t("customProvider.remove")}</button>}
      </div>
      <div className="flex gap-2">
        <button type="button" disabled={disabled} onClick={onDone} className="ui-button">{t("common.cancel")}</button>
        <button type="submit" disabled={disabled || !form.displayName.trim()} className="ui-button flex items-center gap-1.5">{busy === "save" && <Loader2 size={13} className="animate-spin" />}{t(instance ? "common.save" : "customProvider.add")}</button>
      </div>
    </div>
    <ConfirmDialog open={confirmRemove} title={t("customProvider.remove")} body={t("customProvider.removeHint")} confirmLabel={t("customProvider.remove")}
      onCancel={() => setConfirmRemove(false)} onConfirm={() => void remove()} />
  </form>;
}

/** Engines' "Add provider": pick a kind, then fill in its form. Separate
 * from "Add another account", which copies an existing provider. */
export function AddProvider() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CustomProviderKind | null>(null);
  const close = () => { setOpen(false); setKind(null); };
  if (!open) return <button type="button" data-add-provider onClick={() => setOpen(true)} className="ui-button flex items-center gap-1.5"><Plus size={13} />{t("customProvider.add")}</button>;
  return <section data-add-provider-panel aria-label={t("customProvider.add")} className="space-y-3 rounded-2xl border border-hairline/40 p-4">
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-[15px] font-semibold text-ink">{t("customProvider.add")}</h2>
      <button type="button" aria-label={t("common.cancel")} onClick={close} className="text-ink-secondary hover:text-ink"><X size={15} /></button>
    </div>
    {!kind ? <div className="grid gap-2 sm:grid-cols-3">
      {(Object.keys(KIND_KEYS) as CustomProviderKind[]).map((option) => <button key={option} type="button" data-provider-kind={option} onClick={() => setKind(option)}
        className="rounded-xl border border-hairline/40 p-3 text-left hover:border-accent">
        <span className="block text-[13px] font-medium text-ink">{t(KIND_KEYS[option].title)}</span>
        <span className="mt-1 block text-[12px] leading-relaxed text-ink-secondary">{t(KIND_KEYS[option].body)}</span>
      </button>)}
    </div> : <>
      <p className="text-[12px] text-ink-secondary">{t(KIND_KEYS[kind].title)}</p>
      <ProviderForm kind={kind} onDone={close} />
    </>}
  </section>;
}

/** On a provider the owner added: edit its settings, or remove it. */
export function CustomProviderManage({ instance }: { instance: InstanceInfo }) {
  const [open, setOpen] = useState(false);
  const saved = instance.customProvider;
  if (!saved || instance.readOnly) return null;
  return <div data-custom-provider={instance.instanceId} className="mt-4 border-t border-hairline/40 pt-3 text-[12px]">
    {open ? <ProviderForm kind={saved.kind} instance={instance} onDone={() => setOpen(false)} />
      : <button type="button" onClick={() => setOpen(true)} className="ui-button">{t("customProvider.edit")}</button>}
  </div>;
}
