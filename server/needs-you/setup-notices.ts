// Needs you for the owner's setup (model facts): what the model pool and the
// permission checks know that only the owner can act on, listed as setup
// items (shared/api/needs-you.ts) through the UI-07 source seam. Each names
// its engine or model and links to its spot in Settings, Model routing.
//
// - price_change: a model in use (it stands in a level, or was admitted
//   before levels) that was listed free is not any more (PoolEntry.priceChange).
//   It leaves when the model is listed free again, or the owner keeps it
//   (Keep at this price) or removes it: each clears the entry's priceChange.
// - model_change: a model in use now runs another model
//   under the same name, by what its engine says (PoolEntry.modelChange, an
//   alias an update moved). It leaves when the owner keeps
//   or removes it: each clears the entry's modelChange.
// - permission_check: an engine that can run now failed its permission check
//   or the check could not tell, and the owner has not decided for it, so
//   its models are kept out of roles that write code (the same engines
//   Settings names as kept out). It leaves when a check passes or the owner
//   vouches for the engine or keeps it out. An engine updated since the
//   owner decided for it (Re-check needed: the choice does not carry over)
//   and not passing yet is told too, checked or not.
// - sign_in_blocked: a model in use whose sign-in a run (`observed`) or
//   Hattera's sign-in check (`probed`) found refused. A catalog's own word is
//   not a refusal. It leaves when a run or a sign-in check gets through.
//
// One item per engine, or per model of an engine whatever its variants, per
// condition. An item's id names when its condition began (the price change,
// the engine version and result, the refusal), so a condition that comes
// back later is new to the owner again; the same condition read again keeps
// its id and the owner's read state.
//
// Every item is computed from the stores each time the source is read: the
// runtime marks the source changed whenever the routing spine's facts or an
// engine's state may have moved (routing/spine.ts onRoutingFactsChanged).
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import type { NeedsYouSetupKind, NeedsYouSubject } from "../../shared/api/needs-you.ts";
import type { EngineEnforcementView, PoolEntry } from "../../shared/routing.ts";
import { boundText } from "../live/tool-events.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";
import { NEEDS_YOU_TEXT_CHARS } from "./sources.ts";

export const SETUP_SOURCE = "setup";

/** What the source reads, as Settings shows it. */
export interface SetupFacts {
  /** Every pool entry, each with its sign-in fact as runs and sign-in
   * checks observed it, and the evidence (model-auth.ts withObservedAuth
   * with the check state). */
  pool: readonly PoolEntry[];
  /** Every engine's permission check (enforcement-checks.ts views). */
  engines: readonly EngineEnforcementView[];
  /** The name Settings shows for an engine instance. */
  engineName(instanceId: string): string;
}

const ROUTING = "routing";

function item(kind: NeedsYouSetupKind, key: string, subject: NeedsYouSubject, spot: string, createdAt: number, blocking: boolean, text?: string): NeedsYouOpen {
  return {
    id: `${SETUP_SOURCE}:${kind}:${key}`,
    kind,
    where: null,
    subject,
    link: settingsPath(ROUTING, spot),
    createdAt,
    mode: "both",
    blocking,
    durable: true,
    ...(text?.trim() ? { text: boundText(text.trim(), NEEDS_YOU_TEXT_CHARS) } : {}),
  };
}

/** The entries of each model of an engine, in pool order. */
function byModel(entries: readonly PoolEntry[]): PoolEntry[][] {
  const groups = new Map<string, PoolEntry[]>();
  for (const entry of entries) {
    const key = `${entry.instanceId}\u0000${entry.model}`;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return [...groups.values()];
}

/** A model's refused sign-in, as runs and checks observed it. */
const refused = (entry: PoolEntry) =>
  entry.auth?.value === "missing" && (entry.auth.source === "observed" || entry.auth.source === "probed");

/** Every open setup item the facts show. */
export function setupNotices(facts: SetupFacts): NeedsYouOpen[] {
  const items: NeedsYouOpen[] = [];
  const inUse = facts.pool.filter((entry) => entry.status === "in_pool" || (entry.status === "offered" && entry.placedBy !== null));

  for (const entries of byModel(inUse.filter((entry) => entry.priceChange !== null))) {
    // The variant whose price changed first stands for the model.
    const first = entries.reduce((a, b) => (b.priceChange!.at < a.priceChange!.at ? b : a));
    const change = first.priceChange!;
    items.push(item("price_change", `${first.instanceId}:${first.model}:${change.at}`,
      { instanceId: first.instanceId, engine: facts.engineName(first.instanceId), model: first.model, became: change.to },
      settingsSpot.poolModel(first.instanceId, first.model), change.at, true));
  }

  for (const entries of byModel(inUse.filter((entry) => entry.modelChange !== null))) {
    // The variant whose model changed first stands for the model.
    const first = entries.reduce((a, b) => (b.modelChange!.at < a.modelChange!.at ? b : a));
    const change = first.modelChange!;
    items.push(item("model_change", `${first.instanceId}:${first.model}:${change.at}`,
      { instanceId: first.instanceId, engine: facts.engineName(first.instanceId), model: first.model, ran: change.from, runs: change.to },
      settingsSpot.poolModel(first.instanceId, first.model), change.at, true));
  }

  for (const entries of byModel(inUse.filter(refused))) {
    const entry = entries[0]!;
    // Sign-in is per model: every variant carries the same evidence.
    const at = entry.authEvidence?.refusedAt ?? entry.updatedAt;
    items.push(item("sign_in_blocked", `${entry.instanceId}:${entry.model}:${at}`,
      { instanceId: entry.instanceId, engine: facts.engineName(entry.instanceId), model: entry.model },
      settingsSpot.poolModel(entry.instanceId, entry.model), at, false, entry.authEvidence?.lastCheck?.detail));
  }

  for (const engine of facts.engines) {
    const probe = engine.probe;
    if (!engine.ready || engine.owner || probe?.result === "pass") continue;
    const recheck = engine.recheck ?? null;
    if (!probe && !recheck) continue;
    const result = probe?.result ?? "unchecked";
    items.push(item("permission_check", `${engine.instanceId}:${engine.engineVersion ?? ""}:${result}`,
      { instanceId: engine.instanceId, engine: engine.displayName, ...(probe ? { check: probe.result } : {}), ...(recheck ? { recheck: recheck.version } : {}) },
      settingsSpot.enforcement(engine.instanceId), probe?.checkedAt ?? recheck!.at, false, probe?.detail));
  }
  return items;
}

export function createSetupSource(deps: {
  /** The facts now, or null while they cannot be read (the routing spine is
   * off, or the checks are not built yet): the source's items are then left
   * out and it is asked again on the next read. */
  facts(): SetupFacts | null;
}): NeedsYouSource {
  return {
    name: SETUP_SOURCE,
    items() {
      const facts = deps.facts();
      return facts ? setupNotices(facts) : null;
    },
  };
}
