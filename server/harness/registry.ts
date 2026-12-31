// Provider instance registry — port of upstream's ProviderInstanceRegistryLive
// behavior, minus Effect: config map → live instances; unknown driver or
// config-decode failure becomes an UNAVAILABLE SHADOW SNAPSHOT instead of a
// startup failure (that behavior is what makes settings forward/backward
// compatible — do not remove it); dispose tears an instance down without
// touching its siblings.
import { binaryIdentity, detectCli, findCliCandidates, lookUpInLoginShell } from "../env-path.ts";
import { DATA_DIR } from "../config.ts";
import { appCopyChoice, chooseEngineCopy, copyVersion, isAppCopy, ownCopyOf, probeCopyVersions } from "../engine-copies.ts";
import type { CatalogState, DetectionChoice, DetectionReport } from "../../shared/routing.ts";
import { clearObservedMetrics } from "../account-metrics.ts";
import { installNpmEngine, npmAvailable, serverInstallFor } from "../engine-install.ts";
import { installOfficialEngine, officialEngineFor } from "../official-engine-install.ts";
import { routeSessions, type SessionResolver } from "./session-routing.ts";
import { engineRuntime, engineRemoved, hasOwnedEngineFiles, markEngineRemoved, removeEngineFiles, restoreEngine, type EngineRuntime } from "../engine-removal.ts";
import type {
  AnyProviderDriver,
  EngineAccess,
  InstanceConfigMap,
  InstanceId,
  ObservedModelFact,
  ProviderAuthenticationStart,
  ProviderAuthenticationStatus,
  ProviderInstance,
  ProviderSnapshot,
} from "../contracts.ts";

export interface ShadowInstance {
  instanceId: InstanceId;
  driverKind: string;
  displayName: string | undefined;
  /** Raw `config.cli` from disk — an override exists only if this is set. */
  cli: string | undefined;
  shadow: true;
  reason: string;
}

export type RegistryEntry =
  | { instanceId: InstanceId; live: ProviderInstance; shadow?: undefined }
  | { instanceId: InstanceId; live?: undefined; shadow: ShadowInstance };

/** The driver's install descriptor plus what this machine can do about it. */
function withServerInstall(driver: AnyProviderDriver | undefined, npmPresent: boolean, runsOwnCopy = false): AnyProviderDriver["install"] {
  const install = driver?.install;
  if (!install) return undefined;
  // Hattera installs or updates only its own copy. An instance that runs the
  // owner's copy is updated the way the owner installed it (the update
  // notice's command): installing here would add a second copy beside it.
  const server = runsOwnCopy ? null : serverInstallFor(install, cliDefaultOf(driver), npmPresent)
    ?? (driver && cliDefaultOf(driver) && !install.managed ? officialEngineFor(driver.driverKind) : null);
  const platform = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32" ? process.platform : undefined;
  return { ...install, platform, ...(server ? { server } : {}) };
}

/** The `cli` field off a driver's default config, when it has one — the
 * placeholder an override input shows when nothing is set. */
function cliDefaultOf(driver: AnyProviderDriver | undefined): string | undefined {
  if (!driver) return undefined;
  try {
    const cfg = driver.defaultConfig() as { cli?: unknown };
    return typeof cfg?.cli === "string" ? cfg.cli : undefined;
  } catch {
    return undefined;
  }
}

/** Raw `config.cli` straight from disk — shadow snapshots can't decode, so
 * this is the only faithful way to echo back what was configured. */
function cliOfRaw(raw: unknown): string | undefined {
  const cli = (raw as { cli?: unknown } | undefined)?.cli;
  return typeof cli === "string" && cli ? cli : undefined;
}

/** One instance's snapshot reads: the kept value, and the read running now.
 * `seq` orders reads by when they started, so an older one landing last
 * never overwrites a newer one. */
/** The waits between looks at a program that just worked and is not found: 15
 * seconds together, longer than an update takes to put the new one there. */
const LOOK_AGAIN_MS = [1_000, 2_000, 4_000, 8_000] as const;
/** The read found no program that answers. Not so when the engine said
 * something itself: a version, a sign-in it lacks, or that nobody knows. */
const programGone = (snapshot: ProviderSnapshot): boolean =>
  snapshot.state === "unavailable" && !snapshot.unconfirmed && !snapshot.version && snapshot.authenticated === undefined;

interface SnapshotRead {
  instance: ProviderInstance;
  at: number;
  value?: ProviderSnapshot;
  valueSeq: number;
  valueGeneration: number;
  pending?: Promise<ProviderSnapshot>;
  pendingGeneration?: number;
  seq: number;
}

export class ProviderRegistry {
  private byId = new Map<InstanceId, RegistryEntry>();
  /** decoded per-instance `cli` overrides, for describe() — drivers spawn
   * from their own config; this map only reports what was configured */
  private cliByInstance = new Map<InstanceId, string>();
  private accessByInstance = new Map<InstanceId, EngineAccess>();
  private configurations = new Map<InstanceId, InstanceConfigMap[string]>();
  /** Keep failed disposals reachable so retry cannot delete a running runtime. */
  private runtimeStops = new Map<string, ProviderInstance[]>();
  /** What describe() last read of each live instance. A turn's start checks
   * a thread's own engine against it without waiting on that engine's CLI. */
  private lastSnapshots = new Map<InstanceId, ProviderSnapshot>();
  private snapshotReads = new Map<InstanceId, SnapshotRead>();
  /** Bumped when an instance's engine changed (an update finished, another
   * copy was chosen): a read started before it is not an answer after it. */
  private generations = new Map<InstanceId, number>();
  /** The version and binary each live instance last ran, to tell when they
   * change under it (engineMoved). */
  private engineMarks = new Map<InstanceId, { instance: ProviderInstance; version: string | undefined; binary: string | null }>();
  private driversByKind: Map<string, AnyProviderDriver>;
  /** Where Settings-driven npm installs go; the data directory by default. */
  private readonly enginesBaseDir: string | undefined;
  /** Whether npm is on this machine; injectable because the PATH scan also
   * looks in standard install locations, which tests cannot empty. */
  private readonly npmPresent: () => boolean;
  /** Which session a per-session adapter call means (session-routing.ts). */
  private readonly sessions: SessionResolver | undefined;
  /** Told each time a live instance's state is read anew. */
  private readonly onSnapshot: ((instanceId: InstanceId, snapshot: ProviderSnapshot) => void) | undefined;
  private readonly keptAnswers: import("../kept-answers.ts").KeptAnswers | undefined;
  private readonly lookAgainMs: readonly number[];
  private readonly observeModelFact: ((instanceId: InstanceId, model: string, fact: ObservedModelFact) => void) | undefined;

  constructor(drivers: readonly AnyProviderDriver[], options: {
    enginesBaseDir?: string;
    npmAvailable?: () => boolean;
    sessions?: SessionResolver;
    /** Each fresh read of a live instance's state, after it is kept: how the
     * runtime learns an engine was set up or changed version. */
    onSnapshot?: (instanceId: InstanceId, snapshot: ProviderSnapshot) => void;
    /** Keeps a fact a live instance learned about one of its models. */
    keptAnswers?: import("../kept-answers.ts").KeptAnswers;
    observeModelFact?: (instanceId: InstanceId, model: string, fact: ObservedModelFact) => void;
    /** The waits between looks at a program that just worked and is gone. */
    lookAgainMs?: readonly number[];
  } = {}) {
    this.lookAgainMs = options.lookAgainMs ?? LOOK_AGAIN_MS;
    this.observeModelFact = options.observeModelFact;
    this.keptAnswers = options.keptAnswers;
    this.enginesBaseDir = options.enginesBaseDir;
    this.onSnapshot = options.onSnapshot;
    this.npmPresent = options.npmAvailable ?? npmAvailable;
    this.sessions = options.sessions;
    this.driversByKind = new Map(drivers.map((d) => [d.driverKind, d]));
  }

  async load(configs: InstanceConfigMap, decorate?: (instance: ProviderInstance) => ProviderInstance) {
    // A replaced instance keeps its place in the list; new ones follow.
    const slots = [...this.byId.keys()];
    // Create instances concurrently: a driver's create may probe its CLI with
    // a multi-second timeout, and N slow CLIs must not queue on each other.
    // Each entry resolves to the RegistryEntry it becomes — a create or
    // decode failure stays local to its instance, exactly as before.
    const loaded = await Promise.all(
      Object.entries(configs).map(async ([instanceId, entry]) => {
        const ready = await this.createEntry(instanceId, entry, decorate);
        this.configurations.set(instanceId, entry);
        if (entry.access) this.accessByInstance.set(instanceId, entry.access);
        else this.accessByInstance.delete(instanceId);
        // Usable as soon as it is ready, not after the slowest CLI.
        this.byId.set(instanceId, ready);
        return ready;
      }),
    );
    // Config order, not completion order: entries()/describe() are the UI's
    // list and must not shuffle when a slow CLI lands last, nor when one
    // engine is replaced. An entry that a dispose replaced or removed
    // meanwhile is no longer this load's to place.
    const placed = new Set(loaded.filter((entry) => this.byId.get(entry.instanceId) === entry).map((entry) => entry.instanceId));
    const entries = new Map(this.byId);
    this.byId.clear();
    for (const id of [...slots, ...[...entries.keys()].filter((id) => !placed.has(id)), ...placed]) {
      const entry = entries.get(id);
      if (entry && !this.byId.has(id)) this.byId.set(id, entry);
    }
  }

  private async createEntry(
    instanceId: InstanceId,
    entry: InstanceConfigMap[string],
    decorate?: (instance: ProviderInstance) => ProviderInstance,
  ): Promise<RegistryEntry> {
    // Account edits replace only their own process/session state.
    await this.dispose(instanceId);
    clearObservedMetrics(instanceId);
    const driver = this.driversByKind.get(entry.driver);
    if (!driver) {
      return {
        instanceId,
        shadow: {
          instanceId,
          driverKind: entry.driver,
          displayName: entry.displayName,
          cli: cliOfRaw(entry.config),
          shadow: true,
          reason: `unknown driver "${entry.driver}" — kept as configured, unavailable here`,
        },
      };
    }
    const runtime = engineRuntime(driver.driverKind, driver.install, cliDefaultOf(driver));
    if (runtime && engineRemoved(runtime, this.enginesBaseDir)) return {
      instanceId, shadow: { instanceId, driverKind: entry.driver, displayName: entry.displayName ?? driver.metadata.displayName,
        cli: cliOfRaw(entry.config), shadow: true, reason: "This engine was removed from Hattera. Reinstall it or enable an existing server installation to use it again." },
    };
    try {
      const config = entry.config === undefined ? driver.defaultConfig() : driver.decodeConfig(entry.config);
      // Override detection is on the RAW config, never the decoded one:
      // decodeConfig fills in the driver default ("claude", "codex", …),
      // so reading `cli` there would flag every instance as overridden.
      const rawCli = cliOfRaw(entry.config);
      if (rawCli) this.cliByInstance.set(instanceId, rawCli);
      const observe = this.observeModelFact;
      const live = await driver.create({
        instanceId,
        displayName: entry.displayName ?? driver.metadata.displayName,
        environment: entry.environment ?? {},
        enabled: entry.enabled ?? true,
        config,
        ...(this.keptAnswers ? { keptAnswers: this.keptAnswers } : {}),
        ...(observe ? { observeModelFact: (model: string, fact: ObservedModelFact) => observe(instanceId, model, fact) } : {}),
      });
      const ready = decorate ? decorate(live) : live;
      // In place: an instance's getters (its live catalog) must stay live.
      if (this.sessions) (ready as { adapter: ProviderInstance["adapter"] }).adapter = routeSessions(ready.adapter, this.sessions);
      return { instanceId, live: ready };
    } catch (e) {
      return {
        instanceId,
        shadow: {
          instanceId,
          driverKind: entry.driver,
          displayName: entry.displayName ?? driver.metadata.displayName,
          cli: cliOfRaw(entry.config),
          shadow: true,
          reason: e instanceof Error ? e.message : String(e),
        },
      };
    }
  }

  get(instanceId: InstanceId): ProviderInstance | null {
    return this.byId.get(instanceId)?.live ?? null;
  }

  /** The snapshot describe() last read of this live instance; absent before
   * the first read, or for an instance that is not live. */
  lastSnapshot(instanceId: InstanceId): ProviderSnapshot | undefined {
    return this.byId.get(instanceId)?.live ? this.lastSnapshots.get(instanceId) : undefined;
  }

  /** Discovery/admission share a short account-level probe; explicit checks and
   * native dispatch ask for a fresh result. Concurrent callers never spawn
   * duplicate CLI probes, including when several shared bots use one account. */
  async snapshot(instanceId: InstanceId, cached = false): Promise<ProviderSnapshot> {
    const instance = this.get(instanceId);
    if (!instance) return { state: "unavailable", reason: "Provider account is unavailable." };
    const generation = this.generations.get(instanceId) ?? 0;
    const previous = this.snapshotReads.get(instanceId);
    const read: SnapshotRead = previous?.instance === instance ? previous : { instance, at: 0, valueSeq: 0, valueGeneration: 0, seq: 0 };
    // Either way: after the clock was set back, a kept value is not newer than now.
    const age = () => Math.abs(Date.now() - read.at);
    if (cached && read.value && read.valueGeneration === generation && age() < 8000) return read.value;
    const lastKnown = () => read.value && age() < 40_000 ? read.value
      : { state: "unavailable" as const, unconfirmed: "no-answer" as const, reason: "Checking provider account. Refresh status shortly." };
    // A read started before the engine changed is not reused for an answer
    // asked for after it (an update finished while it ran).
    if (read.pending && read.pendingGeneration === generation) return cached ? lastKnown() : read.pending;
    this.snapshotReads.set(instanceId, read);
    const seq = ++read.seq;
    const pending = (async () => {
      const failed = (error: unknown): ProviderSnapshot => ({ state: "unavailable", reason: error instanceof Error ? error.message : String(error) });
      let value: ProviderSnapshot;
      try { value = await instance.snapshot(); }
      catch (error) { value = failed(error); }
      // A program that just worked and is not found now is most often being
      // replaced by its own update: gone for seconds. One failed look does not
      // make it missing, whichever provider it is.
      if (read.value?.state === "available" && this.cliSetting(instanceId, this.driversByKind.get(instance.driverKind))) {
        for (const wait of this.lookAgainMs) {
          if (!programGone(value) || this.get(instanceId) !== instance) break;
          await new Promise((resolve) => { setTimeout(resolve, wait); });
          value = await instance.snapshot().catch(failed);
        }
      }
      if (this.get(instanceId) === instance && seq > read.valueSeq) {
        read.value = value; read.valueSeq = seq; read.valueGeneration = generation; read.at = Date.now(); this.lastSnapshots.set(instanceId, value);
        this.engineMoved(instanceId, instance, value);
        try { this.onSnapshot?.(instanceId, value); }
        catch (error) { console.error(`registry: snapshot listener failed for ${instanceId}: ${error instanceof Error ? error.message : String(error)}`); }
      }
      return value;
    })().finally(() => { if (read.pending === pending) read.pending = undefined; });
    read.pending = pending;
    read.pendingGeneration = generation;
    // A CLI probe can take longer than the peer RPC deadline. Do not hold
    // discovery/admission requests or peer slots open while it runs.
    return cached ? lastKnown() : pending;
  }

  /** Each instance's engine changed outside a snapshot's view (an update
   * finished, the owner chose another copy): its next snapshot is a new
   * read, never one already running. */
  engineChanged(instanceIds: readonly InstanceId[]): void {
    for (const id of instanceIds) this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
  }

  /** A snapshot read a version or a binary other than the instance ran
   * before: what depended on the old one is renewed. The model list is read
   * again, and pooled CLI processes are retired (idle ones now, busy ones
   * when their turn ends) so the next turn starts the binary there now. A
   * read with no version, or no binary found, keeps the last known one: a
   * failed check is not a new engine. */
  private engineMoved(instanceId: InstanceId, instance: ProviderInstance, snapshot: ProviderSnapshot): void {
    const setting = this.cliSetting(instanceId, this.driversByKind.get(instance.driverKind));
    const binary = setting ? binaryIdentity(setting.cli) : null;
    const before = this.engineMarks.get(instanceId);
    const known = before?.instance === instance ? before : undefined;
    this.engineMarks.set(instanceId, { instance, version: snapshot.version ?? known?.version, binary: binary ?? known?.binary ?? null });
    if (!known) return;
    const versionMoved = snapshot.version !== undefined && known.version !== undefined && snapshot.version !== known.version;
    const binaryMoved = binary !== null && known.binary !== null && binary !== known.binary;
    if (!versionMoved && !binaryMoved) return;
    try { instance.retireSessions?.(); }
    catch (error) { console.error(`registry: retiring ${instanceId}'s sessions failed: ${error instanceof Error ? error.message : String(error)}`); }
    void instance.refreshModels?.().catch((error: unknown) => {
      console.error(`registry: refreshing ${instanceId}'s models after its engine changed failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** How the instance's driver is presented and paid for (EngineAccess). */
  access(instanceId: InstanceId): EngineAccess | undefined {
    const entry = this.byId.get(instanceId);
    return entry ? this.accessByInstance.get(instanceId) ?? this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind)?.metadata.access ?? "subscription" : undefined;
  }

  /** The configured executable for instance-scoped maintenance actions.
   * This deliberately comes from the registry/config, never an HTTP body. */
  cliTarget(instanceId: InstanceId): { driverKind: string; cli: string | null } | null {
    const entry = this.byId.get(instanceId);
    if (!entry) return null;
    const driverKind = entry.shadow?.driverKind ?? entry.live!.driverKind;
    const driver = this.driversByKind.get(driverKind);
    return {
      driverKind,
      cli: this.cliByInstance.get(instanceId) ?? entry.shadow?.cli ?? cliDefaultOf(driver) ?? null,
    };
  }

  entries(): RegistryEntry[] {
    return [...this.byId.values()];
  }

  instances(): ProviderInstance[] {
    return [...this.byId.values()].flatMap((e) => (e.live ? [e.live] : []));
  }

  /** What the instance's last catalog probe gave (P1-19). A driver that
   * ships its catalog rather than probing it reports none, so the state is
   * read from the catalog itself. Null for an instance that is not live. */
  catalogState(instanceId: InstanceId): CatalogState | null {
    const instance = this.get(instanceId);
    if (!instance) return null;
    if (instance.catalogState) return instance.catalogState();
    const models = instance.models.options.length;
    const source = instance.models.source;
    return { ...(source ? { source } : {}), state: models ? "ok" : "empty", reason: models ? null : "This engine lists no models.", observedAt: null, models };
  }

  async refreshModels(instanceId: InstanceId): Promise<boolean> {
    const instance = this.get(instanceId);
    if (!instance) return false;
    await instance.refreshModels?.();
    return true;
  }

  /** A driver's own installer (a managed download) first; otherwise the
   * app's verified npm copy, when the driver's install one-liner is an npm package
   * and npm is on PATH. False means Settings has nothing to offer here. */
  async installRuntime(instanceId: InstanceId): Promise<boolean> {
    const entry = this.byId.get(instanceId);
    if (!entry) return false;
    const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
    const runtime = this.runtime(instanceId);
    if (runtime && this.runtimeStops.has(runtime.key)) throw new Error("The engine has not stopped safely. Retry uninstall before reinstalling it.");
    const removed = runtime && engineRemoved(runtime, this.enginesBaseDir);
    if (entry.live?.installRuntime) await entry.live.installRuntime();
    else if (removed && driver?.install?.managed) {
      const saved = this.configurations.get(instanceId)!;
      const temporary = await driver.create({ instanceId, displayName: saved.displayName ?? driver.metadata.displayName,
        enabled: saved.enabled ?? true, environment: saved.environment ?? {},
        config: saved.config === undefined ? driver.defaultConfig() : driver.decodeConfig(saved.config) });
      try {
        if (!temporary.installRuntime) return false;
        await temporary.installRuntime();
      } finally { await temporary.dispose(); }
    } else {
      const refusal = this.ownCopyRefusal(instanceId);
      if (refusal) throw new Error(refusal);
      const cli = cliDefaultOf(driver);
      const server = serverInstallFor(driver?.install, cli, this.npmPresent());
      if (server) await installNpmEngine(server.package, { baseDir: this.enginesBaseDir, cli });
      else {
        const official = driver?.install && cli && !driver.install.managed ? officialEngineFor(driver.driverKind) : null;
        if (!official) return false;
        await installOfficialEngine(official.vendor, this.enginesBaseDir);
      }
    }
    if (removed && runtime) await this.restoreRuntime(instanceId);
    return true;
  }

  private get baseDir(): string {
    return this.enginesBaseDir ?? DATA_DIR;
  }

  /** The owner's own copy this instance runs, when it runs one: a file that
   * is not in Hattera's tools folder, or a path or wrapper the owner set. */
  ownCopy(instanceId: InstanceId): string | null {
    const entry = this.byId.get(instanceId);
    if (!entry) return null;
    const setting = this.cliSetting(instanceId, this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind));
    return setting ? ownCopyOf(setting.cli, this.baseDir) : null;
  }

  /** Why Settings may not install over this instance's copy, or null. */
  ownCopyRefusal(instanceId: InstanceId): string | null {
    const own = this.ownCopy(instanceId);
    return own ? `This engine runs your own copy at ${own}. Hattera does not install a second copy beside it: update it the way you installed it (the update notice shows the command), then choose Check again.` : null;
  }

  /** The owner's choice of copy for this instance's engine CLI: Hattera's
   * ("app") or their own ("own"). Every instance running that CLI sees its
   * engine changed. False when the instance has no CLI to choose for, or
   * Hattera has no copy of it. */
  chooseCopy(instanceId: InstanceId, copy: "app" | "own"): boolean {
    const entry = this.byId.get(instanceId);
    if (!entry) return false;
    const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
    const setting = this.cliSetting(instanceId, driver);
    if (!setting || setting.setByYou) return false;
    if (!findCliCandidates(setting.cli).some((path) => isAppCopy(path, this.baseDir))) return false;
    chooseEngineCopy(this.baseDir, setting.cli, copy);
    this.engineChanged([...this.byId.keys()].filter((id) => {
      const other = this.byId.get(id)!;
      const own = this.cliSetting(id, this.driversByKind.get(other.shadow?.driverKind ?? other.live!.driverKind));
      return own !== undefined && !own.setByYou && own.cli === setting.cli;
    }));
    return true;
  }

  runtime(instanceId: InstanceId): EngineRuntime | null {
    const entry = this.byId.get(instanceId);
    const driver = entry && this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
    return driver ? engineRuntime(driver.driverKind, driver.install, cliDefaultOf(driver)) : null;
  }

  runtimeInstanceIds(instanceId: InstanceId): string[] {
    const runtime = this.runtime(instanceId);
    return runtime ? [...this.byId.keys()].filter(id => this.runtime(id)?.key === runtime.key) : [];
  }

  async removeRuntime(instanceId: InstanceId): Promise<boolean> {
    const runtime = this.runtime(instanceId);
    if (!runtime) return false;
    const configs = Object.fromEntries(this.runtimeInstanceIds(instanceId).map(id => [id, this.configurations.get(id)!]));
    markEngineRemoved(runtime, this.enginesBaseDir);
    try {
      const stopping = [
        ...(this.runtimeStops.get(runtime.key) ?? []).map(instance => ({ instance, stop: () => instance.dispose() })),
        ...Object.keys(configs).map(id => ({ instance: this.get(id), stop: () => this.dispose(id) })),
      ];
      const stopped = await Promise.allSettled(stopping.map(item => item.stop()));
      const failed = stopped.flatMap((result, index) => result.status === "rejected" && stopping[index].instance ? [stopping[index].instance!] : []);
      if (failed.length) this.runtimeStops.set(runtime.key, failed);
      else this.runtimeStops.delete(runtime.key);
      if (stopped.some(result => result.status === "rejected")) throw new Error("The engine could not stop safely. Its files were kept; retry removal from Settings.");
      await removeEngineFiles(runtime, this.enginesBaseDir);
    } finally { await this.load(configs); }
    return true;
  }

  async restoreRuntime(instanceId: InstanceId): Promise<boolean> {
    const runtime = this.runtime(instanceId);
    if (!runtime) return false;
    if (this.runtimeStops.has(runtime.key)) throw new Error("The engine has not stopped safely. Retry uninstall before enabling it.");
    const configs = Object.fromEntries(this.runtimeInstanceIds(instanceId).map(id => [id, this.configurations.get(id)!]));
    restoreEngine(runtime, this.enginesBaseDir);
    await this.load(configs);
    return true;
  }

  async startAuthentication(instanceId: InstanceId): Promise<ProviderAuthenticationStart | null> {
    const instance = this.get(instanceId);
    return instance?.startAuthentication ? instance.startAuthentication() : null;
  }

  async getAuthentication(instanceId: InstanceId, flowId: string): Promise<ProviderAuthenticationStatus | null> {
    const instance = this.get(instanceId);
    return instance?.getAuthentication ? instance.getAuthentication(flowId) : null;
  }

  async completeAuthentication(instanceId: InstanceId, flowId: string, callbackUrl: string): Promise<boolean> {
    const instance = this.get(instanceId);
    if (!instance?.completeAuthentication) return false;
    await instance.completeAuthentication(flowId, callbackUrl);
    return true;
  }

  async cancelAuthentication(instanceId: InstanceId): Promise<boolean> {
    const instance = this.get(instanceId);
    if (!instance?.cancelAuthentication) return false;
    await instance.cancelAuthentication();
    return true;
  }

  /** The binary setting a detection report is about: the owner's, else the
   * driver's default; undefined for an engine without a CLI. */
  private cliSetting(instanceId: InstanceId, driver: AnyProviderDriver | undefined): { cli: string; setByYou: boolean } | undefined {
    const entry = this.byId.get(instanceId);
    const own = this.cliByInstance.get(instanceId) ?? entry?.shadow?.cli;
    if (own) return { cli: own, setByYou: true };
    const fallback = cliDefaultOf(driver);
    return fallback ? { cli: fallback, setByYou: false } : undefined;
  }

  /** One detection pass's slow part (P1-18): asks the login shell, once and
   * with a timeout, for every engine binary no other place has. The rest of
   * the report is a folder scan that describe() redoes on every read. */
  async detect(): Promise<void> {
    // One pass at a time: a caller during a pass shares it.
    this.detecting ??= this.detectOnce().finally(() => { this.detecting = null; });
    return this.detecting;
  }

  private detecting: Promise<void> | null = null;

  private async detectOnce(): Promise<void> {
    const missing = new Set<string>();
    const copies = new Set<string>();
    for (const entry of this.entries()) {
      const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
      const setting = this.cliSetting(entry.instanceId, driver);
      if (!setting) continue;
      const { places, chosen, name } = detectCli(setting.cli, setting);
      // A path the owner set is run as it is, never looked up elsewhere.
      if (!chosen && places.some((place) => place.kind === "login-shell")) missing.add(name);
      for (const place of places) if (place.path && place.kind !== "login-shell") copies.add(place.path);
    }
    // Every copy found answers its --version once per change, so the report
    // can list them all; the login shell is asked meanwhile.
    await Promise.all([missing.size ? lookUpInLoginShell([...missing]) : undefined, probeCopyVersions([...copies])]);
  }

  /** Where this instance's binary was looked for and what each place gave,
   * with the version check's reason on the binary a turn runs. */
  private detection(instanceId: InstanceId, driver: AnyProviderDriver | undefined, snapshot: ProviderSnapshot): DetectionReport | undefined {
    const setting = this.cliSetting(instanceId, driver);
    if (!setting) return undefined;
    const { places, chosen } = detectCli(setting.cli, setting);
    const ran = chosen && snapshot.state === "unavailable" ? places.find((place) => place.path === chosen) : undefined;
    if (ran && snapshot.reason) ran.reason = snapshot.reason;
    for (const place of places) {
      if (!place.path || place.kind === "login-shell" || place.kind === "set-by-you") continue;
      const version = place.path === chosen && snapshot.version ? snapshot.version : copyVersion(place.path);
      if (version !== undefined) place.version = version;
    }
    return { cli: setting.cli, setByYou: setting.setByYou, places, chosen, why: this.why(setting, chosen), checkedAt: Date.now() };
  }

  /** Why the chosen copy is the one a turn runs. */
  private why(setting: { cli: string; setByYou: boolean }, chosen: string | null): DetectionChoice {
    if (!chosen) return "none";
    if (setting.setByYou) return "set-by-you";
    if (!isAppCopy(chosen, this.baseDir)) return "first-found";
    const choice = appCopyChoice(this.baseDir, setting.cli);
    return choice?.reason === "owner" ? "owner-chose-app" : choice?.reason === "only-copy" ? "only-copy" : "app-fallback";
  }

  /** instance snapshots for the model picker: id, driver, models, health */
  async describe() {
    // Multiple instances may share a driver. Scan each default binary once
    // per response instead of repeating filesystem work for every row.
    const candidatesByName = new Map<string, string[]>();
    const candidatesFor = (driver: AnyProviderDriver | undefined): string[] => {
      const name = cliDefaultOf(driver);
      if (!name) return [];
      const cached = candidatesByName.get(name);
      if (cached) return cached;
      const found = findCliCandidates(name);
      candidatesByName.set(name, found);
      return found;
    };
    const npmPresent = this.npmPresent();
    return Promise.all(
      this.entries().map(async (entry) => {
        const driver = this.driversByKind.get(entry.shadow?.driverKind ?? entry.live!.driverKind);
        const runtime = this.runtime(entry.instanceId);
        const runtimeRemoval = runtime ? { key: runtime.key, removed: engineRemoved(runtime, this.enginesBaseDir),
          managed: hasOwnedEngineFiles(runtime, this.enginesBaseDir),
          restoreAvailable: Boolean(cliOfRaw(this.configurations.get(entry.instanceId)?.config) || candidatesFor(driver).length),
          accounts: this.runtimeInstanceIds(entry.instanceId).length } : undefined;
        if (entry.shadow) {
          return {
            instanceId: entry.instanceId,
            driverKind: entry.shadow.driverKind,
            displayName: entry.shadow.displayName ?? entry.shadow.driverKind,
            snapshot: { state: "unavailable", reason: entry.shadow.reason } satisfies ProviderSnapshot,
            models: { default: "", options: [] },
            capabilities: { computerMcp: false, agentsMcp: false, localComputerMcp: false },
            // an unknown driver has no driver record, hence no install path
            access: this.access(entry.instanceId) ?? "subscription",
            install: withServerInstall(driver, npmPresent, this.ownCopy(entry.instanceId) !== null),
            runtimeRemoval,
            cli: entry.shadow.cli,
            cliDefault: cliDefaultOf(driver),
            // a shadow is exactly the "your CLI is broken, pick another"
            // case where the detected-path dropdown matters most
            cliCandidates: candidatesFor(driver),
            detection: this.detection(entry.instanceId, driver, { state: "unavailable", reason: entry.shadow.reason }),
            catalog: null,
          };
        }
        const inst = entry.live;
        const snapshot = await this.snapshot(inst.instanceId);
        return {
          instanceId: inst.instanceId,
          driverKind: inst.driverKind,
          displayName: inst.displayName ?? inst.driverKind,
          snapshot,
          models: inst.models,
          capabilities: {
            computerMcp: inst.adapter.capabilities.computerMcp === true,
            agentsMcp: inst.adapter.capabilities.agentsMcp === true,
            composioMcp: inst.adapter.capabilities.composioMcp === true,
            phoneMcp: inst.adapter.capabilities.phoneMcp === true,
            browserMcp: inst.adapter.capabilities.browserMcp === true,
            images: inst.adapter.capabilities.images === true,
            effortLevels: inst.adapter.capabilities.effortLevels,
            modelVariants: inst.adapter.capabilities.modelVariants === true,
            runsUnlistedModels: inst.adapter.capabilities.runsUnlistedModels === true,
            queueing: inst.adapter.capabilities.queueing === true,
            localComputerMcp: inst.adapter.capabilities.localComputerMcp === true,
            approvalReview: inst.reviewPermission !== undefined,
          },
          access: this.access(entry.instanceId) ?? "subscription",
          install: withServerInstall(driver, npmPresent, this.ownCopy(entry.instanceId) !== null),
          runtimeRemoval,
          authentication: inst.startAuthentication
            ? {
                method: inst.authenticationMethod ?? (inst.getAuthentication && inst.completeAuthentication
                  ? "paste-code" as const // a link to open, then a code pasted back (Claude)
                  : inst.getAuthentication
                    ? "device-code" as const // a code to enter at the provider's page (Codex)
                    : "browser" as const), // a link and a callback URL (managed engines)
                ...(inst.authenticationMethods ? { methods: inst.authenticationMethods } : {}),
                // the browser may remove the stored sign-in to switch accounts
                signOut: inst.signOut !== undefined,
              }
            : undefined,
          cli: this.cliByInstance.get(inst.instanceId),
          cliDefault: cliDefaultOf(driver),
          // every copy of the driver's default binary on the augmented PATH —
          // the dropdown's "detected" entries. Snapshotted per describe() so a
          // newly installed CLI shows up on the next refresh.
          cliCandidates: candidatesFor(driver),
          detection: this.detection(inst.instanceId, driver, snapshot),
          catalog: this.catalogState(inst.instanceId),
        };
      }),
    );
  }

  async disposeAll() {
    await Promise.allSettled([...this.instances(), ...[...this.runtimeStops.values()].flat()].map((i) => i.dispose()));
    this.runtimeStops.clear();
    this.byId.clear();
    this.cliByInstance.clear();
    this.lastSnapshots.clear();
    this.snapshotReads.clear();
    this.engineMarks.clear();
    this.configurations.clear();
  }

  async dispose(instanceId: InstanceId) {
    const entry = this.byId.get(instanceId);
    this.byId.delete(instanceId);
    this.cliByInstance.delete(instanceId);
    this.accessByInstance.delete(instanceId);
    this.lastSnapshots.delete(instanceId);
    this.snapshotReads.delete(instanceId);
    this.engineMarks.delete(instanceId);
    this.configurations.delete(instanceId);
    await entry?.live?.dispose();
  }
}
