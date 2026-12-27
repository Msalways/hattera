// Engines settings — per-instance CLI path override. One "Set CLI…" button
// per engine reveals a picker: a "detected" dropdown of every binary the
// server found on PATH, plus a manual path input. Saving first probes the
// binary (`<cli> --version`, same PATH a real turn uses); a failed probe
// asks before registering — the classic miss is a path the terminal sees
// but this GUI app can't.
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Info, Loader2, RefreshCw, TriangleAlert } from "lucide-react";

import { api, useStore, type InstanceInfo } from "@/state/store";
import { EngineCard, EngineSections, RefreshEngines, engineReady, needsConfiguredRoute } from "./EngineLibrary";
import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { t } from "@/lib/i18n";
import { ApiKeyEngineManage, EngineSetup, EngineUpdateNotice, EngineWarningNotice, ServerEngineInstall, isApiKeyEngine } from "./EngineSetup";
import { ClaudeAccountSettings } from "./ClaudeAccountSettings";
import { CodexAccountSettings } from "./CodexAccountSettings";
import { ProviderProfiles } from "./ProviderProfiles";
import { AddProvider, CustomProviderManage } from "./AddProvider";
import { DEVICE_SIGN_IN_COPY, deviceSignInProvider } from "./DeviceSignIn";
import { AntigravityFreeSpace } from "./AntigravityFreeSpace";
import { providerAccountForm } from "../../shared/provider-account-setup";
import { ProviderAccountSetup } from "./ProviderAccountSetup";
import { EngineRuntimeRemoval } from "./EngineRuntimeRemoval";
import { ApiKeyRow, OpenCodeProviderKeys } from "./ApiKeys";
import type { DetectionPlace, DetectionReport } from "../../shared/routing";
import { instanceRoutes } from "../../shared/api/instances";
import { request } from "@/lib/api";
import { useStoreActions } from "@/state/app-store";

interface ProbeResult {
  ok: boolean;
  version?: string;
  message?: string;
}

function CustomPicker({ instance, cliDefault, onClose, onSaved }: {
  instance: InstanceInfo;
  cliDefault?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [candidates, setCandidates] = useState<string[] | null>(instance.cliCandidates ?? null);
  // `selected` starts EMPTY, never at instance.cli: a wrapper override
  // ("/ag claude agp") has no matching <option>, and a select whose value
  // points at a missing option renders the placeholder while still holding
  // the ghost value — the form would look empty yet refuse to save.
  const [selected, setSelected] = useState<string>("");
  const [manual, setManual] = useState<string>(
    // the current override rides the manual input unless it is exactly a
    // detected path (then the dropdown preselects it below)
    instance.cli && !(instance.cliCandidates ?? []).includes(instance.cli) ? instance.cli : "",
  );
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchedRef = useRef(false);

  // The describe() snapshot can be stale (CLI installed since last refresh);
  // re-fetch candidates once when the picker mounts so the dropdown is current.
  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    api(`/api/cli-candidates?name=${encodeURIComponent(cliDefault ?? "")}`)
      .then(({ candidates: found }: { candidates: string[] }) => {
        setCandidates(found);
        if (!instance.cli) return;
        // preselect a detected override in the dropdown; a non-detected one
        // (wrapper string, moved binary) rides the manual input instead
        if (found.includes(instance.cli)) setSelected(instance.cli);
        else setManual(instance.cli);
      })
      .catch(() => setCandidates((prev) => prev ?? []));
  }, [cliDefault, instance.cli]);

  const value = manual.trim() || selected;
  const dirty = value !== (instance.cli ?? "");
  const busy = probing || saving;

  // Editing the path invalidates a previous probe result.
  useEffect(() => {
    setProbe(null);
  }, [value]);

  const persist = () => {
    if (busy || !value || !dirty) return;
    setSaving(true);
    setError(null);
    const committed = value; // freeze: inputs disable during save, but the
    // closure must not see a later keystroke either
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ cli: committed }),
    })
      // onSaved (refreshInstances) failing must NOT read as "not saved" —
      // the PATCH already returned 200. Close regardless; the global banner
      // from refreshInstances already reports the refresh failure.
      .then(() => Promise.resolve(onSaved()).catch(() => {}))
      .then(onClose)
      .catch((e) => setError(e.message))
      .finally(() => setSaving(false));
  };

  const save = () => {
    if (busy || !value || !dirty) return;
    setProbing(true);
    setError(null);
    api("/api/cli-test", {
      method: "POST",
      body: JSON.stringify({ cli: value, driver: instance.driverKind }),
    })
      .then((result: ProbeResult) => {
        setProbe(result);
        // ok → save immediately; failed → hold for explicit confirmation
        if (result.ok) persist();
      })
      .catch((e) => setError(e.message))
      .finally(() => setProbing(false));
  };

  return (
    <div className="mt-2.5 flex flex-col gap-2">
      {candidates !== null && candidates.length > 0 && (
        <div className="relative">
          <select
            value={manual.trim() ? "" : selected}
            onChange={(e) => {
              setSelected(e.target.value);
              setManual("");
            }}
            aria-label={t("engines.detectedAria", { name: instance.displayName })}
            disabled={busy}
            className="w-full appearance-none rounded-lg border border-hairline/40 bg-inset px-3 py-2 pr-8 font-mono text-[12px] text-ink focus:outline-none disabled:opacity-50"
          >
            <option value="">{t("engines.selectBinary")}</option>
            {candidates.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
          <ChevronDown size={13} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
        </div>
      )}
      <input
        type="text"
        value={manual}
        onChange={(e) => setManual(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (!value || !dirty) return; // nothing to save — same hint the disabled button gives
          save();
        }}
        placeholder={candidates?.length ? t("engines.manualPath") : "/absolute/path/to/cli"}
        aria-label={t("engines.customAria", { name: instance.displayName })}
        spellCheck={false}
        disabled={busy}
        className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-secondary focus:outline-none disabled:opacity-50"
      />
      {probe && !probe.ok && probe.message && (
        <div role="alert" className="flex gap-1.5 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12px] leading-relaxed text-warning">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span>{t("engines.testFailed", { message: probe.message })}</span>
        </div>
      )}
      {probe?.ok && probe.version && (
        <div className="text-[12px] text-success">{t("engines.testPassed", { version: probe.version })}</div>
      )}
      {error && <div role="alert" className="text-[12px] text-danger">{error}</div>}
      <div className="flex justify-end gap-2">
        <button
          onClick={onClose}
          disabled={busy}
          className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised/50 hover:text-ink disabled:opacity-50"
        >
          {t("common.cancel")}
        </button>
        {probe && !probe.ok ? (
          <>
            <button
              onClick={() => setProbe(null)}
              disabled={busy}
              className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised/50 hover:text-ink disabled:opacity-50"
            >
              {t("engines.editPath")}
            </button>
            <button
              onClick={() => persist()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 text-[13px] text-danger hover:bg-raised-hover disabled:opacity-50"
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : t("engines.saveAnyway")}
            </button>
          </>
        ) : (
          <button
            onClick={save}
            disabled={busy || !value || !dirty}
            className={cn(
              "flex w-[72px] items-center justify-center gap-1.5 rounded-lg py-1.5 text-[13px]",
              "bg-raised text-ink hover:bg-raised-hover",
              "disabled:cursor-not-allowed disabled:opacity-50",
            )}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <><Check size={13} />{t("common.save")}</>}
          </button>
        )}
      </div>
    </div>
  );
}

const PLACE_RESULT = {
  "found": "engines.detection.found",
  "not-found": "engines.detection.notFound",
  "no-folder": "engines.detection.noFolder",
  "timed-out": "engines.detection.timedOut",
  "skipped": "engines.detection.skipped",
} as const satisfies Record<DetectionPlace["result"], string>;

const DETECTION_WHY = {
  "set-by-you": "engines.detection.why.setByYou",
  "only-copy": "engines.detection.why.onlyCopy",
  "owner-chose-app": "engines.detection.why.ownerChoseApp",
  "app-fallback": "engines.detection.why.appFallback",
  "first-found": "engines.detection.why.firstFound",
  "none": null,
} as const satisfies Record<NonNullable<DetectionReport["why"]>, string | null>;

/** Every place the engine's binary was looked for, what each gave and why
 * (P1-18), with each copy's version and why the chosen one runs. Where
 * Hattera has its own copy beside the owner's, the owner picks which runs.
 * Set CLI, beside it, points Hattera at a binary. */
function DetectionReportView({ report, instanceId }: { report: DetectionReport; instanceId: string }) {
  const { refreshInstances } = useStoreActions();
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const found = report.places.filter((place) => place.path && place.kind !== "login-shell" && place.kind !== "set-by-you");
  const appFound = found.some((place) => place.kind === "app");
  const ownFound = found.some((place) => place.kind !== "app");
  const offer = report.setByYou || !appFound || !ownFound ? null
    : report.why === "first-found" ? "app" as const
    : report.why === "only-copy" || report.why === "owner-chose-app" ? "own" as const : null;
  const why = report.why ? DETECTION_WHY[report.why] : null;
  const choose = (copy: "app" | "own") => {
    setChoosing(true);
    setError(null);
    request(instanceRoutes.chooseCopy, { params: { instanceId }, body: { copy } })
      .then(() => Promise.resolve(refreshInstances()).catch(() => {}))
      .catch((e) => setError(e.message))
      .finally(() => setChoosing(false));
  };
  return (
    <div data-detection-report className="mt-3">
      <p className="text-[12px] font-medium text-ink">{t("engines.detection.title", { cli: report.cli })}</p>
      {report.setByYou && <p className="mt-1 text-[12px] text-ink-secondary">{t("engines.detection.setByYou")}</p>}
      <p className="mt-1 break-all text-[12px] text-ink-secondary">
        {report.chosen ? t("engines.detection.runs", { path: report.chosen }) : t("engines.detection.none")}
      </p>
      {why && <p data-detection-why={report.why} className="mt-1 text-[12px] text-ink-secondary">{t(why)}</p>}
      {offer && (
        <button type="button" data-detection-choose={offer} disabled={choosing} onClick={() => choose(offer)}
          className="mt-2 rounded-lg bg-raised px-2.5 py-1 text-[12px] text-ink hover:bg-raised-hover disabled:opacity-50">
          {t(offer === "app" ? "engines.detection.useApp" : "engines.detection.useOwn")}
        </button>
      )}
      {error && <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p>}
      <ul className="mt-2 flex flex-col gap-1.5">
        {report.places.map((place, index) => (
          <li key={`${place.kind}:${place.place}:${index}`} data-place-result={place.result} className="text-[11.5px] leading-relaxed">
            <span className={cn("font-medium", place.result === "found" ? "text-success" : "text-ink-secondary")}>{t(PLACE_RESULT[place.result])}</span>
            <span className="text-ink-secondary"> · {place.label}</span>
            {place.path && place.version !== undefined && (
              <span data-place-version className="text-ink-secondary"> · {place.version ?? t("engines.detection.noVersion")}</span>
            )}
            <span className="block break-all font-mono text-[11px] text-ink-secondary">{place.path ?? place.place}</span>
            {place.reason && <span className="block text-ink-secondary">{place.reason}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function EngineRow({ instance }: { instance: InstanceInfo }) {
  const { refreshInstances } = useStoreActions();
  const [open, setOpen] = useState(false);
  const cliMotion = useMenuMotion(open);
  const [switching, setSwitching] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updatedVersion, setUpdatedVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wasOpenFor = useRef<string | null>(null);

  // Close the picker when this instance's override changes to anything else
  // — a save from this row, another tab, or the 5-min refresh. The picker
  // initialized its fields from the OLD value and never re-syncs, so staying
  // open would show stale state.
  useEffect(() => {
    if (wasOpenFor.current !== null && wasOpenFor.current !== instance.cli) {
      setOpen(false);
    }
    wasOpenFor.current = instance.cli ?? null;
  }, [instance.cli]);

  const reset = () => {
    if (switching || updating) return;
    setSwitching(true);
    setError(null);
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ cli: "" }),
    })
      // The reset already succeeded once PATCH returns 200. A follow-up list
      // refresh failure should not tell the user the reset itself failed.
      .then(() => Promise.resolve(refreshInstances()).catch(() => {}))
      .catch((e) => setError(e.message))
      .finally(() => setSwitching(false));
  };

  const updateClaude = () => {
    if (switching || updating) return;
    setUpdating(true);
    setUpdatedVersion(null);
    setError(null);
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}/claude-update`, {
      method: "POST",
      body: JSON.stringify({}),
    })
      .then(async ({ version }: { version: string }) => {
        setUpdatedVersion(version);
        await Promise.resolve(refreshInstances()).catch(() => {});
      })
      .catch((e) => setError(e.message))
      .finally(() => setUpdating(false));
  };

  const policyNote = instance.policy && <p className="mb-2 text-[12px] leading-relaxed text-ink-secondary">
    <span className="font-medium text-ink">{t("policy.managedBy", { organization: instance.policy.organizationName })}</span> · {instance.policy.reason}
  </p>;
  // The trial's AI credit on My Cloud: what it is, and why it is not running when it is not.
  if (instance.trialCredit) return <EngineCard instance={instance}>
    <p data-trial-credit={instance.trialCredit} className="text-[13px] leading-relaxed text-ink-secondary">{t(instance.trialCredit === "used_up" ? "engines.trialCreditUsedUp"
      : instance.trialCredit === "ended" ? "engines.trialCreditEnded" : engineReady(instance) ? "engines.trialCredit" : "engines.trialCreditOwn")}</p>
  </EngineCard>;
  if (instance.readOnly) return <EngineCard instance={instance}>
    {policyNote}
    <p className="text-[13px] leading-relaxed text-ink-secondary">{t("organization.managedEngine")}</p>
    {!engineReady(instance) && <p className="mt-2 text-[12px] text-ink-secondary">{t("organization.engineUnavailable")}</p>}
  </EngineCard>;

  return (
    <EngineCard instance={instance}>
      {policyNote}
      {/* A provider the owner added is set up in its own form (CustomProviderManage). */}
      {instance.customProvider && instance.snapshot.state === "unavailable" && instance.snapshot.reason && (
        <p role="status" className="text-[12px] leading-relaxed text-ink-secondary">{instance.snapshot.reason}</p>
      )}
      {!instance.customProvider && !engineReady(instance) && <EngineSetup instance={instance} intent={needsConfiguredRoute(instance) ? "cloud" : instance.access === "custom" ? "inject" : "cloud"} unframed />}
      {!instance.customProvider && engineReady(instance) && (providerAccountForm(instance.driverKind, instance.instanceId, instance.accountSetup)
        ? <details className="mt-3"><summary className="cursor-pointer text-[12px] text-ink-secondary">{t("engineSetup.account.change")}</summary><ProviderAccountSetup instance={instance} /></details>
        : <ApiKeyEngineManage instance={instance} className="mt-3" />)}
      {instance.snapshot.state === "available" && instance.catalog?.models === 0 && (
        <div role="status" data-catalog-state={instance.catalog.state} className="mt-3 flex gap-1.5 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12px] leading-relaxed text-warning">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span>
            <span className="font-medium">{t("engines.catalog.noModels")}</span>
            {instance.catalog.reason && <span className="block">{instance.catalog.reason}</span>}
            <span className="block">{t("engines.catalog.noModelsBody")}</span>
          </span>
        </div>
      )}
      {instance.snapshot.state === "available" && instance.catalog?.source === "fallback" && instance.catalog.models > 0 && (
        <div role="status" data-catalog-source="fallback" className="mt-3 flex gap-1.5 rounded-lg border border-hairline px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
          <Info size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>
            <span className="font-medium">{t("engines.catalog.fallback")}</span>
            {instance.catalog.reason && <span className="block">{instance.catalog.reason}</span>}
            <span className="block">{t("engines.catalog.fallbackBody")}</span>
          </span>
        </div>
      )}
      {instance.snapshot.state === "available" && instance.catalog?.state === "probe_failed" && instance.catalog.source !== "fallback" && instance.catalog.models > 0 && instance.catalog.reason && (
        <div role="status" data-catalog-state="probe_failed" className="mt-3 flex gap-1.5 rounded-lg border border-hairline px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
          <Info size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>
            <span className="font-medium">{t("engines.catalog.notRefreshed")}</span>
            <span className="block">{instance.catalog.reason}</span>
            <span className="block">{t("engines.catalog.notRefreshedBody")}</span>
          </span>
        </div>
      )}
      {instance.snapshot.update && <EngineUpdateNotice update={instance.snapshot.update} instance={instance} className="mt-3" />}
      {instance.snapshot.warning && <EngineWarningNotice warning={instance.snapshot.warning} className="mt-3" />}
      {instance.claudeAccount && !instance.accountProfile?.isolated && <ClaudeAccountSettings instance={instance} />}
      {engineReady(instance) && instance.snapshot.authenticated === true && (
        instance.authentication?.signOut && (!instance.claudeAccount || instance.accountProfile?.isolated)
          ? <CodexAccountSettings instance={instance} />
          : instance.authentication?.method === "device-code"
          ? <p className="flex items-center gap-1.5 text-[12px] text-success"><Check size={13} />{t(DEVICE_SIGN_IN_COPY[deviceSignInProvider(instance.driverKind)].connectedAccount)}</p>
          : instance.authentication?.method === "paste-code" && !instance.claudeAccount && (
            <p className="flex items-center gap-1.5 text-[12px] text-success"><Check size={13} />{t("engineSetup.claude.connectedAccount")}</p>
          )
      )}
      {instance.freeUpSpace && <AntigravityFreeSpace instance={instance} />}
      {instance.driverKind === "antigravityAgent" && !instance.authentication?.signOut && (
        <div className="mt-3 space-y-3">
          {instance.snapshot.authenticated && <p className="break-words text-[12px] text-ink-secondary">{instance.snapshot.account?.email ?? t("engineSetup.antigravity.emailUnavailable")}</p>}
        </div>
      )}
      {instance.driverKind === "opencodeGo" && !instance.accountProfile?.isolated && instance.snapshot.state === "available" && <details className="mt-3">
        <summary className="cursor-pointer text-[12px] text-ink-secondary">{t("engineSetup.account.providerKeys")}</summary>
        <div className="mt-3 space-y-3"><ApiKeyRow section="opencodeGo" /><OpenCodeProviderKeys /></div>
      </details>}
      <ProviderProfiles instance={instance} />
      <CustomProviderManage instance={instance} />
      {!instance.runtimeRemoval?.removed && (instance.cli || instance.cliDefault || instance.install?.command || instance.install?.server || instance.install?.managed) && <details
        data-engine-advanced
        // Open while the engine cannot run: where its binary was looked for is the answer to "why not".
        open={instance.snapshot.state === "unavailable" && instance.detection !== undefined ? true : undefined}
        className="mt-4 border-t border-hairline/40 pt-3">
        <summary className="cursor-pointer rounded-md py-1 text-[12px] font-medium text-ink-secondary outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">{t("engines.library.advanced")}</summary>
        {instance.snapshot.state === "available" && instance.install?.server && instance.driverKind !== "claudeAgent" && !instance.cli && !instance.snapshot.update && (
          <ServerEngineInstall instance={instance} mode="update" />
        )}
        {instance.detection && <DetectionReportView report={instance.detection} instanceId={instance.instanceId} />}
        <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{t("engines.footer")}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px]">
          {instance.cli ? (
            <span className="w-full break-all font-mono text-[11.5px] text-ink-secondary" title={instance.cli}>
              {instance.cli}
            </span>
          ) : (
            instance.cliDefault && (
              <span className="break-all font-mono text-[11px] text-ink-secondary">{instance.cliDefault}</span>
            )
          )}
          {instance.snapshot.version && (
            <span className="break-all text-[11px] text-ink-secondary" title={instance.snapshot.version}>
              {instance.snapshot.version}
            </span>
          )}
          <span className="flex-1" />
          {instance.driverKind === "claudeAgent" && (
            <button
              onClick={updateClaude}
              disabled={switching || updating}
              className="flex shrink-0 items-center gap-1 text-[11.5px] text-ink-secondary hover:text-ink disabled:opacity-50"
            >
              {updating ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              {updating ? t("engines.updating") : t("engines.updateClaude")}
            </button>
          )}
          {instance.cli && (
            <button
              onClick={reset}
              disabled={switching || updating}
              className="shrink-0 text-[11.5px] text-ink-secondary hover:text-ink disabled:opacity-50"
            >
              {switching ? t("engines.resetting") : t("engines.reset")}
            </button>
          )}
          <button
            onClick={() => setOpen((v) => !v)}
            disabled={updating}
            aria-expanded={open}
            className={cn(
              "shrink-0 rounded-lg border border-hairline/40 px-3 py-1 text-[12px]",
              open ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
              "disabled:opacity-50",
            )}
          >
            {t("engines.setCli")}
          </button>
        </div>
        {updatedVersion && (
          <div role="status" className="mt-1 text-[12px] text-success">{t("engines.claudeUpdated", { version: updatedVersion })}</div>
        )}
        {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
        {cliMotion.shown && (
          <div className={cliMotion.className} {...cliMotion.exitProps}>
            <CustomPicker
              instance={instance}
              cliDefault={instance.cliDefault}
              onClose={() => setOpen(false)}
              onSaved={refreshInstances}
            />
          </div>
        )}
      </details>}
      <EngineRuntimeRemoval instance={instance} />
    </EngineCard>
  );
}

export function EnginesSettings() {
  const { state } = useStore();
  // every KNOWN-driver instance has cliDefault; unknown-driver shadows have
  // neither unless an override was set. Including them keeps a Reset-able row
  // (and a Set CLI… path) for engines the running build doesn't recognize.
  // Key engines have no CLI; keep them once their key is saved, or the card
  // (and the only way back to a mistyped key) vanishes (MOCA-292).
  const rows = state.instances.filter((i) => i.readOnly || i.customProvider || i.cli !== undefined || i.cliDefault !== undefined || i.snapshot.state === "unavailable" || isApiKeyEngine(i));

  return (
    <div className="flex min-w-0 flex-col gap-6 pb-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60 space-y-2 px-4">
          <h1 className="text-[22px] font-semibold tracking-tight text-ink">{t("settings.engines.title")}</h1>
          <p className="mt-2 max-w-lg text-[13px] leading-relaxed text-ink-secondary">{t("engines.library.intro")}</p>
        </div>
        <RefreshEngines />
      </div>
      <div className="px-4"><AddProvider /></div>
      <EngineSections instances={rows} renderEngine={(instance) => <EngineRow instance={instance} />} />
    </div>
  );
}
