// The route decision record (P1-13): one immutable row per decision the
// router makes (route_decisions is append-only). The router stays pure; this
// is where a decision gets its id and is written.
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import { isLevel, type Level } from "../../shared/routing.ts";
import type { Candidate, Exclusion, RouteDecisionDraft } from "./router.ts";

export interface RouteDecision extends RouteDecisionDraft {
  id: string;
}

export interface RouteDecisionStore {
  record(draft: RouteDecisionDraft): RouteDecision;
  get(id: string): RouteDecision | null;
}

/** A route_decisions row as SQLite returns it; toDecision reads it. */
export interface DecisionRow {
  id: string;
  decided_at: number;
  role_id: string;
  requested_by_json: string;
  profile_json: string;
  constraints_json: string;
  policy_json: string;
  pool_version: number;
  quota_snapshot_at: number | null;
  candidates_json: string;
  excluded_json: string;
  chosen_instance_id: string;
  chosen_model: string;
  chosen_variant: string;
  chosen_vendor: string | null;
  chosen_tier: string;
  chosen_by: RouteDecisionDraft["chosenBy"];
  reason: string | null;
  concerns_json: string;
  why: string | null;
  work_level: string | null;
  raised_json: string | null;
}

/** A level as stored; null for the tier a decision from before levels kept
 * in the same column. */
const levelStored = (value: string | null | undefined): Level | null => (isLevel(value) ? value : null);

export function toDecision(row: DecisionRow): RouteDecision {
  return {
    id: row.id,
    roleId: row.role_id,
    requestedBy: JSON.parse(row.requested_by_json),
    profile: JSON.parse(row.profile_json),
    constraints: JSON.parse(row.constraints_json),
    policy: JSON.parse(row.policy_json),
    poolVersion: Number(row.pool_version),
    quotaSnapshotAt: row.quota_snapshot_at === null ? null : Number(row.quota_snapshot_at),
    candidates: (JSON.parse(row.candidates_json) as Candidate[]).map((candidate) => ({ ...candidate, level: candidate.level ?? null })),
    excluded: (JSON.parse(row.excluded_json) as Exclusion[]).map((excluded) => ({ ...excluded, level: excluded.level ?? null })),
    chosen: { instanceId: row.chosen_instance_id, model: row.chosen_model, variant: row.chosen_variant, vendor: row.chosen_vendor, level: levelStored(row.chosen_tier), ...(isLevel(row.chosen_tier) || !row.chosen_tier ? {} : { tier: row.chosen_tier }) },
    level: levelStored(row.work_level),
    why: row.why ?? null,
    ...(row.raised_json ? { raised: JSON.parse(row.raised_json) as RouteDecisionDraft["raised"] } : {}),
    chosenBy: row.chosen_by,
    reason: row.reason,
    concerns: JSON.parse(row.concerns_json),
    decidedAt: Number(row.decided_at),
  };
}

export function createRouteDecisionStore(hdb: { db: DatabaseSync }): RouteDecisionStore {
  const { db } = hdb;
  const get = (id: string) => {
    const row = db.prepare("SELECT * FROM route_decisions WHERE id = ?").get(id) as DecisionRow | undefined;
    return row ? toDecision(row) : null;
  };
  return {
    record(draft) {
      const id = ulid(draft.decidedAt);
      db.prepare(`INSERT INTO route_decisions (id, decided_at, role_id, requested_by_json, profile_json, constraints_json, policy_json, pool_version,
        quota_snapshot_at, candidates_json, excluded_json, chosen_instance_id, chosen_model, chosen_variant, chosen_vendor, chosen_tier, chosen_by,
        reason, concerns_json, why, work_level, raised_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, draft.decidedAt, draft.roleId, JSON.stringify(draft.requestedBy), JSON.stringify(draft.profile), JSON.stringify(draft.constraints),
        JSON.stringify(draft.policy), draft.poolVersion, draft.quotaSnapshotAt, JSON.stringify(draft.candidates), JSON.stringify(draft.excluded),
        draft.chosen.instanceId, draft.chosen.model, draft.chosen.variant, draft.chosen.vendor, draft.chosen.level ?? draft.chosen.tier ?? "", draft.chosenBy, draft.reason,
        JSON.stringify(draft.concerns), draft.why, draft.level, draft.raised?.length ? JSON.stringify(draft.raised) : null,
      );
      return get(id)!;
    },
    get,
  };
}
