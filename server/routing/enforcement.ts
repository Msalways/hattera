// Per-call enforcement facts (model facts, rule 5): whether an engine stops
// before each action its own boundary does not contain is probed, not
// assumed. This store keeps, per engine identity (driver kind, command,
// version, and Hattera's version for an engine that reports none), what
// Hattera's permission check showed and what the owner said.
//
// Routing reads `enforces`: the owner's word when there is one (source
// `owner`), else the check's (source `probed`): a pass is true, a fail is
// false, and a check that could not tell is null. With neither the engine is
// unchecked and the fact is null, which the router's `no-enforcement` rule
// never reads as yes.
import type { DatabaseSync } from "node:sqlite";

import type { EnforcementResult, EnforcementSource } from "../../shared/routing.ts";
import { inTransaction } from "./transaction.ts";

/** The engine a fact belongs to. A different command or version is a
 * different engine, checked on its own. */
export interface EngineIdentity {
  driverKind: string;
  /** The command the engine runs; empty when the harness runs the tools. */
  cli: string;
  /** The version the engine reported; empty when it reported none. */
  version: string;
  /** Hattera's own version when the engine reported none, else empty. An
   * engine with no version of its own (the chat-completions family) runs
   * its tool loop and permission asks in Hattera's code, so Hattera's
   * version is what changes it: an update is a new engine, checked again. */
  harness: string;
  /** The instance, for an owner's own provider (Add provider): its address,
   * headers, models or agent settings make it an engine of its own, so it
   * is checked on its own. Empty for every other engine. */
  instance: string;
}

/** The identity of the engine an instance runs: its driver kind, command
 * and reported version, `hatteraVersion` when it reported none, and the
 * instance id when the instance is an owner's own provider. */
export function engineIdentity(engine: { driverKind: string; cli: string | null | undefined; version: string | null | undefined; ownInstance?: string }, hatteraVersion: string): EngineIdentity {
  const version = engine.version?.trim() ?? "";
  return { driverKind: engine.driverKind, cli: engine.cli ?? "", version, harness: version ? "" : hatteraVersion, instance: engine.ownInstance ?? "" };
}

export interface ProbeRecord {
  result: EnforcementResult;
  detail: string;
  checkedAt: number;
  /** The instance the check ran on. */
  instanceId: string;
}

export interface EnforcementRecord {
  probe: ProbeRecord | null;
  owner: { enforces: boolean; at: number } | null;
}

export interface EnforcementFact {
  enforces: boolean | null;
  source: EnforcementSource | null;
}

export interface EnforcementStore {
  get(identity: EngineIdentity): EnforcementRecord | null;
  recordProbe(identity: EngineIdentity, probe: ProbeRecord): void;
  /** `null` removes the owner's word; the probe's result stays. */
  setOwner(identity: EngineIdentity, enforces: boolean | null, at?: number): void;
  /** The owner's latest word on another version of the same engine (same
   * kind and command): a vouch the new version does not inherit, shown as
   * needing a re-check rather than lost without a word. */
  ownerOnOtherVersion(identity: EngineIdentity): { version: string; enforces: boolean; at: number } | null;
}

/** The fact routing reads from a record. */
export function enforcementFact(record: EnforcementRecord | null): EnforcementFact {
  if (record?.owner) return { enforces: record.owner.enforces, source: "owner" };
  if (record?.probe) return { enforces: record.probe.result === "pass" ? true : record.probe.result === "fail" ? false : null, source: "probed" };
  return { enforces: null, source: null };
}

interface Row {
  probe_result: EnforcementResult | null;
  probe_detail: string | null;
  probed_at: number | null;
  probed_instance: string | null;
  owner_enforces: number | null;
  owner_at: number | null;
}

const KEY = "engine_kind = ? AND engine_cli = ? AND engine_version = ? AND engine_harness = ? AND engine_instance = ?";
const keyOf = (identity: EngineIdentity) => [identity.driverKind, identity.cli, identity.version, identity.harness, identity.instance] as const;

export function createEnforcementStore(db: DatabaseSync, now: () => number = Date.now): EnforcementStore {
  const get = (identity: EngineIdentity): EnforcementRecord | null => {
    const row = db.prepare(`SELECT probe_result, probe_detail, probed_at, probed_instance, owner_enforces, owner_at FROM engine_enforcement WHERE ${KEY}`)
      .get(...keyOf(identity)) as Row | undefined;
    if (!row) return null;
    return {
      probe: row.probe_result !== null && row.probed_at !== null
        ? { result: row.probe_result, detail: row.probe_detail ?? "", checkedAt: row.probed_at, instanceId: row.probed_instance ?? "" }
        : null,
      owner: row.owner_enforces !== null && row.owner_at !== null ? { enforces: row.owner_enforces === 1, at: row.owner_at } : null,
    };
  };
  return {
    get,
    ownerOnOtherVersion(identity) {
      // Another version: the engine's own, or Hattera's for an engine with none.
      // An own provider's word stays its own (engine_instance).
      const row = db.prepare(`SELECT engine_version, engine_harness, owner_enforces, owner_at FROM engine_enforcement
        WHERE engine_kind = ? AND engine_cli = ? AND engine_instance = ? AND NOT (engine_version = ? AND engine_harness = ?) AND owner_enforces IS NOT NULL AND owner_at IS NOT NULL
        ORDER BY owner_at DESC LIMIT 1`).get(identity.driverKind, identity.cli, identity.instance, identity.version, identity.harness) as
        { engine_version: string; engine_harness: string; owner_enforces: number; owner_at: number } | undefined;
      return row ? { version: row.engine_version || row.engine_harness, enforces: row.owner_enforces === 1, at: row.owner_at } : null;
    },
    recordProbe(identity, probe) {
      db.prepare(`INSERT INTO engine_enforcement (engine_kind, engine_cli, engine_version, engine_harness, engine_instance, probe_result, probe_detail, probed_at, probed_instance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (engine_kind, engine_cli, engine_version, engine_harness, engine_instance) DO UPDATE SET
          probe_result = excluded.probe_result, probe_detail = excluded.probe_detail,
          probed_at = excluded.probed_at, probed_instance = excluded.probed_instance`)
        .run(...keyOf(identity), probe.result, probe.detail, probe.checkedAt, probe.instanceId);
    },
    setOwner(identity, enforces, at = now()) {
      inTransaction(db, () => {
        if (enforces === null) {
          db.prepare(`UPDATE engine_enforcement SET owner_enforces = NULL, owner_at = NULL WHERE ${KEY}`).run(...keyOf(identity));
          // A row that held only the owner's word goes with it.
          db.prepare(`DELETE FROM engine_enforcement WHERE ${KEY} AND probe_result IS NULL`).run(...keyOf(identity));
          return;
        }
        db.prepare(`INSERT INTO engine_enforcement (engine_kind, engine_cli, engine_version, engine_harness, engine_instance, owner_enforces, owner_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (engine_kind, engine_cli, engine_version, engine_harness, engine_instance) DO UPDATE SET owner_enforces = excluded.owner_enforces, owner_at = excluded.owner_at`)
          .run(...keyOf(identity), enforces ? 1 : 0, at);
      });
    },
  };
}
