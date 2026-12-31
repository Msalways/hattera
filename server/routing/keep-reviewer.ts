// High-risk work is reviewed by a model that made none of it. The router
// chose each run's model alone, so a small pool could run out: one slice of a
// group on one model, the next, being high risk, on the only other one, and
// nobody was left to review the two together. The review then never ran, and
// the finished work waited for the owner.
//
// Here the last model that could review such work is found before the next
// run of it is routed, and kept out of that run (RouteConstraints.keep). It
// is the review's own choice (reviewPick) that says who could, so it holds
// for whatever providers are signed in: with a third model known to be
// another one, nothing is kept.
import type { PoolKey, RolePolicy } from "../../shared/routing.ts";
import { DEFAULT_LEVEL } from "../../shared/routing.ts";
import type { Maker, NamesSeen } from "./independence.ts";
import { notKnown, sameModel } from "./model-identity.ts";
import { reviewPick, reviewRoleOf, type ReviewChains } from "./review-chain.ts";
import type { Risk } from "./risk.ts";
import { decide, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";

/** A run that has not said yet what it runs on counts as on what it was
 * asked to: the entry the pool lists. */
function onPaper(world: RouterWorld, maker: Maker): Maker {
  const name = maker.requested;
  if (maker.turns.length || !name) return maker;
  const entry = world.pool.entries.find((found) => found.instanceId === name.instanceId && found.model === name.model);
  return entry ? { ...maker, turns: [{ instanceId: entry.instanceId, model: entry.model, identity: entry.identity ?? notKnown("not-recorded") }] } : maker;
}
const madeOn = (world: RouterWorld, key: Pick<PoolKey, "instanceId" | "model">): Maker =>
  onPaper(world, { runId: "next", botId: "next", requested: { instanceId: key.instanceId, model: key.model }, vendor: null, turns: [] });

/** The models that the next run of this work must leave free, because one of
 * them is all that is left to review it: none for work below high risk, none
 * while two could, and none when nobody can any more. `makers`: who made the
 * work so far. A limit does not count: it ends. */
export function keptForReview(world: RouterWorld, roles: readonly RolePolicy[], work: { risk: Risk; makers: readonly Maker[]; names?: NamesSeen }): PoolKey[] {
  const reviewer = reviewRoleOf(roles);
  if (work.risk !== "high" || !reviewer) return [];
  const open: RouterWorld = { ...world, quota: { ...world.quota, headroom: (key) => ({ ...world.quota.headroom(key), refusal: null }) } };
  const makers = work.makers.map((maker) => onPaper(open, maker));
  const pick = (also: readonly Maker[]) => reviewPick(open, reviewer, { risk: "high", level: DEFAULT_LEVEL, diversity: "required", makers: [...makers, ...also], ...(work.names ? { names: work.names } : {}) });
  const first = pick([]);
  if (!first.ok) return [];
  const last = first.decision.chosen;
  if (pick([madeOn(open, last)]).ok) return [];
  const identity = world.pool.entries.find((entry) => entry.instanceId === last.instanceId && entry.model === last.model)?.identity;
  return world.pool.entries.filter((entry) => (entry.instanceId === last.instanceId && entry.model === last.model) || (identity && entry.identity && sameModel(entry.identity, identity) === "yes"))
    .map(({ instanceId, model, variant }) => ({ instanceId, model, variant }));
}

/** The same for a run a lead hands out: with the slices of its review group,
 * and the run it redoes. The first slice of a group counts the model that
 * ordinary slices go to as a maker, since most of the group will be made on
 * it: so the order the slices are handed out in does not matter. */
export function keptForSlice(chains: Pick<ReviewChains, "groupMembers" | "makersOfRun" | "names">, world: RouterWorld, roles: readonly RolePolicy[],
  slice: { role: RolePolicy; risk: Risk; groupId: string | null; grouped: boolean; redoes: string | null }): PoolKey[] {
  if (slice.role.writerClass === "reader" || slice.role.assurance.high.review === "off") return [];
  const members: Run[] = slice.groupId ? chains.groupMembers(slice.groupId) : [];
  const risk: Risk = slice.risk === "high" || members.some((run) => run.risk.level === "high") ? "high" : slice.risk;
  if (risk !== "high") return [];
  const ids = new Set([...members.map((run) => run.id), ...(slice.redoes ? [slice.redoes] : [])]);
  const makers = [...ids].flatMap((id) => chains.makersOfRun(id));
  if (!makers.length && slice.grouped) {
    const usual = decide(world, { role: slice.role, requestedBy: { kind: "system", component: "keep-reviewer" } });
    if (usual.ok) makers.push(madeOn(world, usual.decision.chosen));
  }
  return keptForReview(world, roles, { risk, makers, names: chains.names });
}
