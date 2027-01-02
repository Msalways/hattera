import type { AccountReporting } from "../../shared/account-usage";
import type { InstanceInfo } from "@/state/store";
import { engineReady } from "./EngineLibrary";

export interface PlanWindow {
  available: boolean;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
}

export interface PlanExtra {
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt: string | null;
}

export interface PlanModelUsage {
  name: string;
  windows: PlanExtra[];
}

export interface PlanProvider {
  reporting?: AccountReporting;
  id: string;
  name: string;
  driver: string;
  plan: string | null;
  ok: boolean;
  error: string | null;
  /** "sign-in": the allowance check could not use this account's sign-in. */
  errorKind?: "sign-in";
  fiveHour: PlanWindow;
  weekly: PlanWindow;
  extra: PlanExtra[];
  models?: PlanModelUsage[];
}

export interface PlanUsageReport {
  refreshing?: boolean;
  fetchedAt: string;
  providers: PlanProvider[];
}

export function dueResetDeadlines(report: PlanUsageReport, now: number, seen: Set<string>): string[] {
  const due: string[] = [];
  for (const provider of report.providers) {
    if (!provider.ok) continue;
    const stamps = [
      ...(provider.reporting?.metrics.map((entry) => entry.resetsAt) ?? []),
      provider.fiveHour.available ? provider.fiveHour.resetsAt : null,
      provider.weekly.available ? provider.weekly.resetsAt : null,
      ...provider.extra.map((extra) => extra.resetsAt),
      ...(provider.models ?? []).flatMap((model) => model.windows.map((entry) => entry.resetsAt)),
    ];
    for (const resetsAt of stamps) {
      if (!resetsAt || seen.has(resetsAt) || due.includes(resetsAt)) continue;
      const at = Date.parse(resetsAt);
      if (Number.isFinite(at) && at <= now) due.push(resetsAt);
    }
  }
  return due;
}

/** Find the provider row that matches the current model instance/account. */
export function planProviderForInstance(report: PlanUsageReport | null, instanceId: string | undefined): PlanProvider | null {
  if (!report || !instanceId) return null;
  return report.providers.find((provider) => provider.id === instanceId) ?? null;
}

const WEEK_SECONDS = 7 * 24 * 60 * 60;

/** The plan's use this week for the sidebar's foot (UI-55): the highest
 * weekly percent any signed-in plan reports, so the line warns about the
 * plan nearest its limit. A provider's own reporting comes first (a percent
 * metric over a seven-day window); the older weekly window otherwise. Null
 * when no plan reports a weekly figure. */
export function weeklyPlanUsed(report: PlanUsageReport | null): { percent: number; provider: string } | null {
  let best: { percent: number; provider: string } | null = null;
  for (const provider of report?.providers ?? []) {
    if (!provider.ok) continue;
    const metric = provider.reporting?.metrics.find((entry) => entry.unit === "percent" && entry.windowSeconds === WEEK_SECONDS && (entry.used !== null || entry.remaining !== null));
    const used = metric
      ? metric.used ?? (metric.remaining === null ? null : 100 - metric.remaining)
      : provider.weekly.available ? provider.weekly.usedPercent : null;
    if (used === null || !Number.isFinite(used)) continue;
    const percent = Math.max(0, Math.min(100, Math.round(used)));
    if (!best || percent > best.percent) best = { percent, provider: provider.name };
  }
  return best;
}

/** The accounts that are connected, or that reported something before, apart
 * from the engines Hattera merely knows: those have no usage to show. An
 * account this page knows nothing about is shown, never hidden. */
export function splitByConnection(providers: readonly PlanProvider[], instances: readonly InstanceInfo[]): { shown: PlanProvider[]; unconnected: PlanProvider[] } {
  const known = new Map(instances.map((instance) => [instance.instanceId, instance]));
  const shown: PlanProvider[] = [], unconnected: PlanProvider[] = [];
  for (const provider of providers) {
    const instance = known.get(provider.id);
    const reported = Boolean(provider.reporting?.metrics.length) || provider.fiveHour?.available || provider.weekly?.available;
    (!instance || reported || engineReady(instance) ? shown : unconnected).push(provider);
  }
  return { shown, unconnected };
}
