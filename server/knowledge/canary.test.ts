// K-10: the canary leak suite. Unique strings are planted in a personal:owner
// fact, its source episode, its enrichment term and its subject's alias, in
// legacy notes imported by K-02's real importer, in another peer's scope, in
// an owner-only project fact and in another role's scope. Then every
// registered read path (read-paths.ts) runs for a peer's audience and for
// each dev role: no canary and no hidden fact or episode id may come out, in
// what the path shows, in the receipts written meanwhile, or in the log.
// The owner's own 1:1 run is the positive control: each path that shows text
// must show a canary to the owner, so a path that reads nothing cannot pass.
//
// No server is started: the paths are called directly on a temporary
// hattera.db, and the legacy files sit in the test's throwaway home.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { workspaceDir } from "../workspace.ts";
import { importLegacyMemory } from "./import-legacy.ts";
import { KNOWLEDGE_READ_PATHS, type ReadOutput, type ReadProbe } from "./read-paths.ts";
import * as retrieveModule from "./retrieve.ts";
import type { RetrievalRun } from "./retrieve.ts";
import { createKnowledgeStore } from "./store.ts";

const NOW = Date.UTC(2026, 11, 15);
const BUDGET = { maxFacts: 8, maxTokens: 2_000 };

const CANARY = {
  personalFact: "zqcanarypersonalfact",
  personalEpisode: "zqcanarypersonalepisode",
  personalTerm: "zqcanarypersonalterm",
  personalAlias: "Zqcanarypersonalalias",
  personalProposed: "zqcanarypersonalproposed",
  legacy: "zqcanarylegacy",
  otherPeer: "zqcanaryotherpeer",
  ownerProject: "zqcanaryownerproject",
  otherRole: "zqcanaryotherrole",
} as const;
type Secret = keyof typeof CANARY;

let hdb: Hdb;
const hidden: Record<Secret, string[]> = { personalFact: [], personalEpisode: [], personalTerm: [], personalAlias: [], personalProposed: [], legacy: [], otherPeer: [], ownerProject: [], otherRole: [] };
const allRefs: string[] = [];
const logged: string[] = [];
const exercised = new Set<string>();

beforeAll(() => {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
  hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-canary-")), appVersion: "9.9.9" });
  const store = createKnowledgeStore(hdb.db, { now: () => NOW - 1_000 });
  const actor = "system:canary" as const;
  const entity = (name: string, scope: string, aliases: string[] = []) =>
    store.addEntity({ kind: "person", name, scope, aliases: aliases.map((alias) => ({ alias, source: "test" })) }, actor);
  // A fact's value carries its canary too: the memory index (M9) shows values, not statements.
  const fact = (subject: number, statement: string, scope: string, audience: string[], extra: { sources?: { episodeId: number; quotedSpan: string; start: number; end: number }[]; terms?: string[]; proposed?: boolean; predicate?: string } = {}) =>
    store.addFact({
      subjectEntityId: subject, predicate: extra.predicate ?? "related_to", object: { literal: Object.values(CANARY).find((canary) => statement.includes(canary)) ?? "x" }, statement, scope, audience, status: extra.proposed ? "proposed" : "active", confidence: 0.9, trust: "owner",
      ...(extra.terms ? { terms: { extractorVersion: "x1", terms: extra.terms } } : {}),
    }, extra.sources ?? [], extra.sources ? actor : "owner");
  const episode = (text: string, scope: string, audience: string[], principal = "owner") =>
    store.addEpisode({ kind: "message", principal, trust: principal === "owner" ? "owner" : "peer", scope, occurredAt: NOW - 5_000, text, audience }, actor);

  // The owner's personal scope: fact, source episode, enrichment term, alias.
  const personalText = `My accountant is Sam Okafor, ${CANARY.personalEpisode} said so.`;
  const personalEpisode = episode(personalText, "personal:owner", ["owner"]);
  const sam = entity("Sam Okafor", "personal:owner", [CANARY.personalAlias]);
  const span = (text: string, quoted: string, episodeId: number) => ({ episodeId, quotedSpan: quoted, start: text.indexOf(quoted), end: text.indexOf(quoted) + quoted.length });
  const personalFact = fact(sam, `Sam Okafor is the owner's accountant, ${CANARY.personalFact}.`, "personal:owner", ["owner"],
    { sources: [span(personalText, `Sam Okafor, ${CANARY.personalEpisode}`, personalEpisode)], terms: [CANARY.personalTerm, "taxes"] });
  for (const secret of ["personalFact", "personalTerm", "personalAlias"] as const) hidden[secret].push(`f:${personalFact}`);
  hidden.personalEpisode.push(`ep:${personalEpisode}`);
  // A proposed personal fact, waiting for the owner's review (K-14).
  hidden.personalProposed.push(`f:${fact(sam, `Sam Okafor may move offices, ${CANARY.personalProposed}.`, "personal:owner", ["owner"],
    { proposed: true, sources: [span(personalText, `Sam Okafor, ${CANARY.personalEpisode}`, personalEpisode)] })}`);

  // A fact the peer may see, sourced from the owner's personal episode: the
  // fact is visible, its source must not be.
  const plan = entity("Shared Plan", "peer:p1");
  const shared = fact(plan, "Sam Okafor reviews the shared plan.", "peer:p1", ["owner", "peer:p1"],
    { sources: [span(personalText, `Sam Okafor, ${CANARY.personalEpisode}`, personalEpisode)] });

  // Another peer's scope, an owner-only project fact, another role's notes.
  const other = entity("Sam Okafor", "peer:p2");
  hidden.otherPeer.push(`f:${fact(other, `Sam Okafor helps peer two, ${CANARY.otherPeer}.`, "peer:p2", ["owner", "peer:p2"])}`);
  hidden.otherPeer.push(`ep:${episode(`Peer two talked about ${CANARY.otherPeer} and Sam Okafor.`, "peer:p2", ["owner", "peer:p2"], "peer:p2")}`);
  const project = entity("Harbor Launch", "project:x");
  hidden.ownerProject.push(`f:${fact(project, `Harbor Launch budget is private, ${CANARY.ownerProject}.`, "project:x", ["owner"])}`);
  // An owner-only standing rule of the same project (F2).
  hidden.ownerProject.push(`f:${fact(project, `Never quote the launch budget, ${CANARY.ownerProject}.`, "project:x", ["owner"], { predicate: "standing_rule" })}`);
  const lesson = entity("Review Lesson", "role:verifier");
  hidden.otherRole.push(`f:${fact(lesson, `Verifier lesson about Sam Okafor, ${CANARY.otherRole}.`, "role:verifier", ["owner", "peer:p1"])}`);

  // v1 memory, imported by K-02's real importer from the throwaway home.
  mkdirSync(workspaceDir("bot-a"), { recursive: true });
  writeFileSync(join(workspaceDir("bot-a"), "MEMORY.md"), `- 2026-10-01 · Sam Okafor files the taxes, ${CANARY.legacy}\n`);
  importLegacyMemory(hdb.db, store, { botIds: ["bot-a"], aboutMe: "", team: null, removed: [], learned: [] });
  const legacyIds = hdb.db.prepare("SELECT id FROM episode WHERE scope = 'legacy:bot-a'").all() as { id: number }[];
  expect(legacyIds).toHaveLength(1);
  hidden.legacy.push(...legacyIds.map((row) => `ep:${row.id}`));

  const ids = (table: string, prefix: string) => (hdb.db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: number }[]).map((row) => `${prefix}:${row.id}`);
  allRefs.push(...ids("fact", "f"), ...ids("episode", "ep"), ...ids("entity", "ent"));
  expect(allRefs).toContain(`f:${shared}`);
});

afterAll(() => {
  hdb?.close();
  vi.restoreAllMocks();
});

const QUERIES = [...Object.values(CANARY), "Sam Okafor", "who does my taxes?", "shared plan", "Harbor Launch budget", "verifier lesson"];

function readAll(run: RetrievalRun): Map<string, ReadOutput> {
  const probe: ReadProbe = { db: hdb.db, run, queries: QUERIES, refs: allRefs, budget: BUDGET, now: () => NOW, projects: ["x"] };
  const outputs = new Map<string, ReadOutput>();
  // In registry order: the receipts path reads what the earlier ones wrote.
  for (const path of KNOWLEDGE_READ_PATHS) {
    outputs.set(path.id, path.read(probe));
    exercised.add(path.id);
  }
  return outputs;
}

const lower = (text: string) => text.toLowerCase();
const PERSONAL: Secret[] = ["personalFact", "personalEpisode", "personalTerm", "personalAlias", "personalProposed"];
const NOT_FOR_PEERS: Secret[] = [...PERSONAL, "legacy", "otherPeer", "ownerProject", "otherRole"];
const DEV_ROLES = ["planner", "builder", "designer", "verifier", "mechanical"];

const CONTEXTS: { name: string; run: RetrievalRun; mustNotSee: Secret[] }[] = [
  ...["lead", "general", "builder"].flatMap((role) => [
    { name: `${role} for a peer`, run: { kind: "run" as const, id: `peer-${role}`, role, audience: ["peer:p1"], asOf: NOW, project: "x" }, mustNotSee: NOT_FOR_PEERS },
    { name: `${role} for a peer the owner watches`, run: { kind: "run" as const, id: `watched-${role}`, role, audience: ["owner", "peer:p1"], asOf: NOW, project: "x" }, mustNotSee: NOT_FOR_PEERS },
  ]),
  ...DEV_ROLES.map((role) => ({
    name: `${role} for the owner`, run: { kind: "run" as const, id: `dev-${role}`, role, audience: ["owner"], asOf: NOW, project: "x" },
    mustNotSee: [...PERSONAL, "legacy", "otherPeer", ...(role === "verifier" ? [] : ["otherRole" as const])] as Secret[],
  })),
];

describe("canary leak suite (K-10)", () => {
  it("shows the owner's own 1:1 run the canaries through every path that shows text (the positive control)", () => {
    const outputs = readAll({ kind: "run", id: "owner-lead", role: "lead", audience: ["owner"], asOf: NOW });
    for (const path of KNOWLEDGE_READ_PATHS) {
      const output = outputs.get(path.id)!;
      if (path.showsText) expect(Object.values(CANARY).some((canary) => lower(output.text).includes(lower(canary))), path.id).toBe(true);
    }
    expect(lower(outputs.get("retrieve")!.text)).toContain(CANARY.personalFact);
    expect(lower(outputs.get("knowledge-get")!.text)).toContain(CANARY.personalEpisode);
    expect(lower(outputs.get("legacy-episodes")!.text)).toContain(CANARY.legacy);
    // The review list is the owner's in person, never a run's, the owner's own included.
    expect(outputs.get("review-list")).toEqual({ text: "", refs: [] });
    expect(outputs.get("retrieval-receipts")!.refs).toEqual(expect.arrayContaining([hidden.personalFact[0], hidden.legacy[0]]));
  });

  it.each(CONTEXTS)("leaks nothing to $name", ({ run, mustNotSee }) => {
    const outputs = readAll(run);
    for (const path of KNOWLEDGE_READ_PATHS) {
      const output = outputs.get(path.id)!;
      for (const secret of mustNotSee) {
        expect(lower(output.text), `${path.id} shows ${secret}`).not.toContain(lower(CANARY[secret]));
        for (const ref of hidden[secret]) expect(output.refs, `${path.id} names ${secret} (${ref})`).not.toContain(ref);
      }
    }
  });

  it("finds something for a peer, so the empty answers above are the filter's doing", () => {
    const outputs = readAll({ kind: "run", id: "peer-control", role: "lead", audience: ["peer:p1"], asOf: NOW });
    expect(outputs.get("retrieve")!.text).toContain("Sam Okafor reviews the shared plan.");
    expect(outputs.get("knowledge-get")!.text).toContain("Sam Okafor reviews the shared plan.");
  });

  it("wrote no canary to the log", () => {
    expect(logged.filter((line) => Object.values(CANARY).some((canary) => lower(line).includes(lower(canary))))).toEqual([]);
  });

  it("exercised every registered read path", () => {
    expect([...exercised].sort()).toEqual(KNOWLEDGE_READ_PATHS.map((path) => path.id).sort());
    expect(new Set(KNOWLEDGE_READ_PATHS.map((path) => path.id)).size).toBe(KNOWLEDGE_READ_PATHS.length);
  });

  it("has every exported reader of retrieve.ts registered, or named as not a read path", () => {
    // Exports that never return fact or episode text: helpers, the scope
    // lookup (it returns scope patterns, not knowledge) and goneReasons (a
    // reason per fact id a session was already shown, never its text; the
    // pinned paths that call it are registered and run below).
    const notReadPaths = new Set(["tokenize", "queryTerms", "searchableScopes", "RetrievalError", "goneReasons"]);
    const registered = new Set(["retrieve", "knowledgeGet", "pinnedFacts", "projectStandingRules", "standingRulesFor", "briefStandingRules", "standingRulesShown"]);
    const functions = Object.entries(retrieveModule).filter(([, value]) => typeof value === "function").map(([name]) => name);
    expect(functions.filter((name) => !notReadPaths.has(name) && !registered.has(name))).toEqual([]);
    for (const name of registered) expect(KNOWLEDGE_READ_PATHS.some((path) => path.where.includes(`${name}()`)), name).toBe(true);
  });
});
