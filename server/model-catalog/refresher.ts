// Hattera keeps its copy of models.dev's catalog fresh by itself: on a
// personal install it fetches the public catalog about twice a day, so a
// model the catalog lists as free keeps counting as free. A dated free price
// stops counting after FREE_PRICE_MAX_AGE_MS (24 hours, shared/routing.ts);
// without a refresh every free model there would turn unknown once a day.
//
// The schedule:
// - A refresh is due REFRESH_INTERVAL_MS (12 hours) after the copy's own
//   date, plus a random 0 to REFRESH_JITTER_MS (1 hour), drawn again each
//   time, so installs started together do not all ask models.dev at once.
//   The longest wait after a good refresh is 13 hours: a still-free model's
//   price is renewed with 11 hours to spare, and a refresh that fails has
//   that long to be retried before the price expires.
// - At startup, a copy older than REFRESH_INTERVAL_MS (or none, or one
//   dated in the future) is refreshed after a short random delay
//   (STARTUP_DELAY_MS), so boot never waits for it; a younger copy keeps
//   its due time.
// - A failure keeps the old copy (the store never replaces it with a bad
//   reply) and retries after 15 minutes, doubling to at most 4 hours, each
//   with up to a quarter more at random. A success returns to the schedule.
//   Five retries fit in the 11 hours above.
// - One fetch at a time: a scheduled refresh and "Refresh now" share it.
// - The wall clock is read again at least every WAKE_MAX_MS (10 minutes), so
//   a computer that slept through the due time refreshes soon after it
//   wakes; a single long timer would count only the time it was awake.
// - After a refresh that renewed the copy (new data, or models.dev saying
//   it is unchanged, which renews its date), `onRefreshed` re-reads the
//   catalogs of the engines that price from it.
//
// Where it is off, and why, is modelCatalogRefreshPolicy below.
import type { PriceListRefreshOff, PriceListSource, PriceListStatus } from "../../shared/routing.ts";
import { CATALOG_DISABLE_ENV, type CatalogOrigin, type CatalogRefreshResult, type ModelCatalogStore } from "./catalog.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const REFRESH_INTERVAL_MS = 12 * HOUR;
export const REFRESH_JITTER_MS = HOUR;
export const STARTUP_DELAY_MS = { min: 5_000, max: 60_000 } as const;
export const RETRY_BASE_MS = 15 * MINUTE;
export const RETRY_MAX_MS = 4 * HOUR;
/** A retry waits up to this share longer than its base, at random. */
export const RETRY_JITTER = 0.25;
export const WAKE_MAX_MS = 10 * MINUTE;

/** What decides whether this install may fetch the catalog by itself. */
export interface ModelCatalogRefreshState {
  env: Record<string, string | undefined>;
  /** features.modelCatalogRefresh: undefined means the default (on). */
  setting: boolean | undefined;
  /** OMB_ADMIN_*: a team workspace an organisation hosts. */
  hostedWorkspace: boolean;
  /** An OMB Cloud home: a machine Hattera runs for its customer. */
  cloudHome: boolean;
  /** A desktop an organisation manages: its policy or connection is applied,
   * or its saved enrollment is on disk while the desktop app delivers it. */
  organisationManaged: boolean;
  /** An enterprise licence is in force. */
  enterprise: boolean;
}

/** Null when Hattera may fetch models.dev's catalog by itself, else why not.
 *
 * On by default on a personal install (the desktop app, `hattera` from a
 * terminal, a server someone runs for themselves). Off wherever someone
 * other than the person using it runs the install, because there the
 * operator decides what the server reaches on the network: a hosted team
 * workspace, an OMB Cloud home, an organisation-managed desktop, an
 * enterprise licence. Those reasons win over the setting, which can only
 * turn it off. OMB_DISABLE_MODEL_CATALOG_FETCH=1 turns it off anywhere,
 * for an operator who allows no outbound calls; then "Refresh now" is off
 * too. */
export function modelCatalogRefreshPolicy(state: ModelCatalogRefreshState): PriceListRefreshOff | null {
  if (state.hostedWorkspace) return "hosted-workspace";
  if (state.cloudHome) return "cloud-home";
  if (state.organisationManaged) return "organisation-managed";
  if (state.enterprise) return "enterprise";
  if (state.env[CATALOG_DISABLE_ENV] === "1") return "env";
  if (state.setting === false) return "setting";
  return null;
}

const SOURCE: Record<CatalogOrigin, PriceListSource> = { cache: "hattera", opencode: "opencode", snapshot: "bundled", empty: "none" };

export interface ModelCatalogRefresherOptions {
  store: Pick<ModelCatalogStore, "refresh" | "cachedAt" | "get" | "lastFailureReason">;
  /** The policy now (modelCatalogRefreshPolicy); asked before every fetch. */
  off: () => PriceListRefreshOff | null;
  /** The copy was renewed: re-read the engines that price from it. */
  onRefreshed: () => void | Promise<void>;
  now?: () => number;
  /** In [0, 1), as Math.random. */
  random?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  log?: (line: string) => void;
}

export class ModelCatalogRefresher {
  private readonly options: ModelCatalogRefresherOptions;
  private timer: unknown;
  private started = false;
  private dueAt: number | null = null;
  private failures = 0;
  private running: Promise<void> | null = null;
  private lastSuccessAt: number | null = null;
  private lastFailure: { at: number; reason: string } | null = null;

  constructor(options: ModelCatalogRefresherOptions) {
    this.options = options;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private random(): number {
    return (this.options.random ?? Math.random)();
  }

  private log(line: string): void {
    (this.options.log ?? ((text: string) => console.warn(text)))(`[model-catalog] ${line}`);
  }

  /** When the copy is next due: REFRESH_INTERVAL_MS after its date plus
   * jitter, or soon when it is missing, too old or dated in the future. */
  private scheduleFromCopy(startup: boolean): void {
    const now = this.now();
    const at = this.options.store.cachedAt();
    if (at === undefined || at > now || now - at >= REFRESH_INTERVAL_MS) {
      const { min, max } = STARTUP_DELAY_MS;
      this.dueAt = now + (startup ? min + Math.floor(this.random() * (max - min)) : 0);
      return;
    }
    this.dueAt = at + REFRESH_INTERVAL_MS + Math.floor(this.random() * REFRESH_JITTER_MS);
  }

  /** Begin the schedule. Idempotent; the timer never holds the process open. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.scheduleFromCopy(true);
    this.wake();
  }

  stop(): void {
    this.started = false;
    if (this.timer !== undefined) (this.options.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  private arm(ms: number): void {
    const set = this.options.setTimer ?? ((run: () => void, delay: number) => {
      const timer = setTimeout(run, delay);
      timer.unref?.();
      return timer;
    });
    this.timer = set(() => {
      this.timer = undefined;
      this.wake();
    }, ms);
  }

  private wake(): void {
    if (!this.started || this.timer !== undefined || this.running) return;
    const now = this.now();
    if (this.dueAt === null || now < this.dueAt) {
      this.arm(Math.max(1_000, Math.min((this.dueAt ?? now) - now, WAKE_MAX_MS)));
      return;
    }
    if (this.options.off() !== null) {
      // Ask again later: the policy can change while the server runs.
      this.arm(WAKE_MAX_MS);
      return;
    }
    void this.run(false);
  }

  /** One fetch, shared: a call while one runs waits for that one. */
  private run(force: boolean): Promise<void> {
    this.running ??= this.attempt(force).finally(() => {
      this.running = null;
      this.wake();
    });
    return this.running;
  }

  private async attempt(force: boolean): Promise<void> {
    const result: CatalogRefreshResult = await this.options.store.refresh(force ? { force: true } : { maxAgeMs: REFRESH_INTERVAL_MS });
    const now = this.now();
    if (result === "failed") {
      this.failures += 1;
      this.lastFailure = { at: now, reason: this.options.store.lastFailureReason ?? "unknown error" };
      const base = Math.min(RETRY_BASE_MS * 2 ** (this.failures - 1), RETRY_MAX_MS);
      this.dueAt = now + base + Math.floor(this.random() * base * RETRY_JITTER);
      return;
    }
    if (result === "disabled") {
      // The store's own switch is off: no fetch, and ask again later.
      this.dueAt = now + WAKE_MAX_MS;
      return;
    }
    this.failures = 0;
    if (result === "updated" || result === "not-modified") {
      this.lastSuccessAt = now;
      try {
        await this.options.onRefreshed();
      } catch (error) {
        this.log(`refreshed, but the engines could not re-read their catalogs (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    this.scheduleFromCopy(false);
  }

  /** "Refresh now": a forced fetch, unless the policy forbids it. */
  async refreshNow(): Promise<{ off: PriceListRefreshOff | null }> {
    const off = this.options.off();
    if (off !== null) return { off };
    if (this.timer !== undefined) {
      (this.options.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout)))(this.timer);
      this.timer = undefined;
    }
    await this.run(true);
    return { off: null };
  }

  /** Settles once no refresh is running. */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  status(): PriceListStatus {
    const catalog = this.options.store.get();
    const updatedAt = catalog.origin === "empty" ? null : Date.parse(catalog.updatedAt);
    const off = this.options.off();
    return {
      source: SOURCE[catalog.origin],
      updatedAt: updatedAt === null || Number.isNaN(updatedAt) ? null : updatedAt,
      off,
      refreshing: this.running !== null,
      lastSuccessAt: this.lastSuccessAt,
      lastFailure: this.lastFailure,
      nextAt: off === null && this.started ? this.dueAt : null,
    };
  }
}
