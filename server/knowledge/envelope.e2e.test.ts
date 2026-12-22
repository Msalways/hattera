// K-12 done check, end to end on the scripted fake engine (CI): with the
// routing spine, knowledge and the owner's switch on, the lead delegates a
// Builder slice on project harbor whose brief names a personal fact by id.
// The worker's first message carries the run's knowledge section (the
// project fact, and not the personal one), and the run's envelope receipt
// counts the dropped id without naming it. It also carries the owner's
// standing rules for harbor and for all work, verbatim (benchmark fix F2c),
// named in a receipt of their own.
//
// Facts are synthetic, written through the store before the server starts.
// A run's project is a registered project, kept by its id (project-scope
// plan 4.1), so harbor is registered on a fixture repository first and its
// facts are filed under `project:<its id>`, the scope the run reads.
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openHdb } from "../hdb/open.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { fixtureRepo, OWNER } from "../testing/workspace-fixture.ts";
import { createProjectStore } from "../workspaces/projects.ts";
import { OWNER_RULES_HEADER, PROJECT_RULES_HEADER } from "./envelope.ts";
import { STANDING_RULE } from "./predicates.ts";
import { createKnowledgeStore } from "./store.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const key = (threadId: string, botId: string) => `${threadId}.${botId}`;
const idsIn = (text: string) => ({ threadId: /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "", runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "" });

posixOnly("a delegated run's knowledge section (K-12)", () => {
  let h: SpineHarness;
  let personal = 0;
  let project = 0;
  let projectRule = 0;
  let ownerRule = 0;
  const PROJECT_RULE = "Commit subjects start with the ticket key and a colon, then a lower-case summary.";
  const OWNER_RULE = "From now on, never force push to a shared branch.";

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-knowledge-envelope-",
      instances: () => ({}),
      seededInstances: 1,
      gateByBot: true,
      features: { knowledge: true, knowledgeMemory: true },
      prepare: async (dir) => {
        const hdb = openHdb({ dataDir: dir, appVersion: "0.0.0-e2e" });
        try {
          const registered = await createProjectStore(hdb).register({
            name: "harbor", components: [{ componentId: "harbor", path: fixtureRepo({ setup: null }), gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }],
          });
          const scope = `project:${registered.id}`;
          const store = createKnowledgeStore(hdb.db);
          const harbor = store.addEntity({ kind: "project", name: "Harbor", scope }, "system:e2e");
          const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:e2e");
          const add = (subject: number, statement: string, scope: string) => store.addFact({
            subjectEntityId: subject, predicate: "note", object: { literal: "x" }, statement, scope, audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
          }, [], "owner");
          project = add(harbor, "Harbor deploys run from the deploy pipeline on main only.", scope);
          personal = add(owner, "The owner's deploy password hint is the dog's name.", "personal:owner");
          const rule = (subject: number, statement: string, scope: string) => store.addFact({
            subjectEntityId: subject, predicate: STANDING_RULE, object: { literal: statement }, statement, scope, audience: ["owner"], status: "active", confidence: 0.95, trust: "owner",
          }, [], "owner");
          projectRule = rule(harbor, PROJECT_RULE, scope);
          ownerRule = rule(owner, OWNER_RULE, "work_prefs:owner");
        } finally {
          hdb.close();
        }
      },
    });
    // A chained mention runs without the agents server: its gate is "peer".
    h.release("peer");
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  const prompts = (gate: string): string[] => {
    const file = join(h.gates, `${gate}.prompts.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
  };

  it("puts the run's knowledge in the worker's first message and writes its receipt", async () => {
    const model = (await h.pool()).entries.find((entry: { instanceId: string }) => entry.instanceId === "gated").model;
    const lead = await h.createBot("Lead", "gated", model);
    const builder = await h.createBot("Builder", "gated", model);

    for (const file of [`${key(lead.threadId, lead.id)}.gate`, `${key(lead.threadId, lead.id)}.json`]) rmSync(join(h.gates, file), { force: true });
    const sent = await h.api("POST", `/api/bots/${lead.id}/messages`, { text: "Delegate the deploy fix.", threadId: lead.threadId });
    expect(sent.status).toBe(202);
    const call = await h.proxyCall(key(lead.threadId, lead.id), "delegate", {
      bot_id: builder.id, role: "builder", project: "harbor", title: "Deploy fix", reason: "the test's account",
      selection: { instance_id: "gated", model },
      brief: { goal: "Fix the Harbor deploy pipeline script.", scope_in: "deploy pipeline", files: ["scripts/deploy.ts"], done_check: "pnpm test passes", facts: [`f:${personal}`] },
    });
    expect(call.isError, call.text).toBe(false);
    h.release(key(lead.threadId, lead.id));
    const { threadId, runId } = idsIn(call.text);
    expect(runId).not.toBe("");

    const worker = key(threadId, builder.id);
    await expect.poll(() => prompts(worker).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const first = prompts(worker)[0]!;
    expect(first).toContain("Knowledge for this run (frozen for the run;");
    expect(first).toContain(`[f:${project}]`);
    expect(first).toContain("Harbor deploys run from the deploy pipeline on main only.");
    expect(first).not.toContain("password");
    // F2c: the owner's rules, verbatim, the lead never having retold them.
    for (const line of [PROJECT_RULES_HEADER, `- ${PROJECT_RULE}`, OWNER_RULES_HEADER, `- ${OWNER_RULE}`]) expect(first).toContain(line);
    h.release(worker);

    const rules = h.query("SELECT served_json FROM retrieval_receipt WHERE subject_id = ? AND json_extract(decisions_json, '$.standingRules') = 1", runId) as { served_json: string }[];
    expect(rules).toHaveLength(1);
    expect(JSON.parse(rules[0]!.served_json)).toEqual(expect.arrayContaining([`f:${projectRule}`, `f:${ownerRule}`]));
    const receipts = h.query("SELECT subject_kind, moment, lists_json, served_json, decisions_json FROM retrieval_receipt WHERE subject_id = ? AND json_extract(decisions_json, '$.standingRules') IS NULL", runId) as
      { subject_kind: string; moment: string; lists_json: string; served_json: string; decisions_json: string }[];
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ subject_kind: "run", moment: "envelope" });
    expect(JSON.parse(receipts[0]!.served_json)).toContain(`f:${project}`);
    expect(JSON.parse(receipts[0]!.decisions_json)).toMatchObject({ briefDropped: 1 });
    expect(JSON.parse(receipts[0]!.lists_json).brief).toEqual([]);
  }, 120_000);
});
