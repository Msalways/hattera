// A run's project as the lead reads it (rnd/project-scope-plan.md 4.1 to
// 4.3): resolved by id or name, labelled relative to the asking thread in
// every view of past work, and links across projects refused.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { BotRecord } from "../store.ts";
import { createDelegateInternal, linkRefusal } from "./delegate-internal.ts";
import { createDelegations, leadReport, interruptedReport, type DelegatedResult } from "./delegate.ts";
import { chainReport, type ReviewChain } from "./review-chain.ts";
import { askFixRefusal, crossProjectRefusal, flushProjectOf, knowledgeProjectOf, projectCountLine, projectLabel, projectLabels, projectName, requesterProjectLine, resolveProject, sessionProjectOf, taskProject,
  threadLabels, threadProject, threadProjectOf, type ProjectRegistry, type ThreadRun } from "./run-project.ts";
import { createRunStore, type NewRun, type RunStore } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

// Project ids in the format the registry gives them.
const ALPHA = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const BETA = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const GONE = "01JCCCCCCCCCCCCCCCCCCCCCCC";

/** A registry the test can rename and remove projects in. */
function registry(projects: Array<{ id: string; name: string }> = [{ id: ALPHA, name: "alpha" }, { id: BETA, name: "beta" }]): ProjectRegistry & { projects: typeof projects } {
  return { projects, get: (id) => projects.find((project) => project.id === id) ?? null, list: () => [...projects].sort((a, b) => a.name.localeCompare(b.name)) };
}

const LEAD = "lead-bot";
const THREAD = "lead-thread";

let lastHdb: Hdb | null = null;
/** A run store whose registry rows hold alpha and beta (as registry()
 * does), each with an `app` component and a workspace `ws-<name>`. */
function openRuns(): RunStore {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-run-project-")), appVersion: "9.9.9" });
  opened.push(hdb);
  lastHdb = hdb;
  for (const [id, name] of [[ALPHA, "alpha"], [BETA, "beta"]] as const) {
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(id, name);
    hdb.db.prepare("INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, commands_json, created_at, updated_at) VALUES (?, 'app', '.git', 'main', '[]', 1, 1)").run(id);
    hdb.db.prepare(`INSERT INTO workspaces (id, project_id, component_id, kind, purpose, branch, state, path_rel, place_id, created_at, updated_at)
      VALUES (?, ?, 'app', 'git', 'slice', ?, 'ready', ?, 'host', 1, 1)`).run(`ws-${name}`, id, `hattera/${name}`, `wt/${name}`);
  }
  return createRunStore(hdb);
}

/** Writes a run's project as an old release could: any value, unchecked. */
const storeRaw = (runId: string, project: string) => lastHdb!.db.prepare("INSERT INTO run_project (run_id, project) VALUES (?, ?)").run(runId, project);

let session = 0;
/** A delegated run the lead asked for from `thread`, in `project`. */
function delegated(runs: RunStore, project: string | null, overrides: Partial<NewRun> = {}) {
  session += 1;
  return runs.create({
    kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker", roleId: "builder",
    threadId: `worker-${session}`, sessionKey: `worker-${session}`, requester: { botId: LEAD, threadId: THREAD }, ...(project ? { project } : {}), ...overrides,
  });
}

/** list_runs and get_run as the lead calls them, on a spine of real runs. */
function tools(runs: RunStore, projects: ProjectRegistry, workspaces: Record<string, { componentId: string; branch: string | null }> = {}) {
  const spine = {
    runs, projects, checkStates: { shown: () => null }, workspaces: { get: (id: string) => workspaces[id] ?? null },
    chains: { chainOfWork: () => null, stepOf: () => null, get: () => null, steps: () => [], findings: () => [] },
  };
  const handle = createDelegateInternal({ spine: () => spine } as never);
  const call = async (path: string, body: unknown, threadId = THREAD) => {
    const reply = await handle("POST", path, async () => body, { threadId, depth: 0, openedThreads: 0 }, { id: LEAD } as BotRecord);
    return reply!;
  };
  return {
    list: async (body: Record<string, unknown> = {}, threadId?: string) => call("/api/internal/runs/list", body, threadId),
    get: async (runId: string, threadId?: string) => call("/api/internal/runs/get", { runId }, threadId),
  };
}

describe("a run's project is a registered project (4.1)", () => {
  it("resolves by id or by name to the id, and refuses an unknown name with the registered projects", () => {
    const projects = registry();
    expect(resolveProject(ALPHA, projects)).toEqual({ ok: true, value: ALPHA });
    expect(resolveProject("beta", projects)).toEqual({ ok: true, value: BETA });
    expect(resolveProject("gamma", projects)).toEqual({ ok: false, error: `there is no project gamma; the registered projects are alpha (${ALPHA}), beta (${BETA})` });
    expect(resolveProject("gamma", registry([]))).toMatchObject({ ok: false, error: expect.stringContaining("none yet") });
  });

  it("names a stored project by its name at display; a removed id reads removed, and a value that is no project id reads unregistered", () => {
    const projects = registry();
    expect(projectName(ALPHA, projects)).toBe("alpha");
    projects.projects[0]!.name = "alpha-renamed";
    expect(projectName(ALPHA, projects)).toBe("alpha-renamed");
    expect(projectName(GONE, projects)).toBe(`${GONE} (removed)`);
    expect(projectName("hattera-old", projects)).toBe("unregistered: hattera-old");
  });
});

describe("the thread's project", () => {
  it("is the one project of the runs the thread asked for, ignoring runs with no project and runs cancelled before they started", () => {
    expect(threadProjectOf([])).toEqual({ kind: "none" });
    expect(threadProjectOf([{ project: null, registered: false, status: "succeeded", started: true }])).toEqual({ kind: "none" });
    expect(threadProjectOf([{ project: ALPHA, registered: true, status: "succeeded", started: true }, { project: BETA, registered: true, status: "cancelled", started: false }])).toEqual({ kind: "one", project: ALPHA });
    // A run cancelled after it ran did work there: it counts.
    expect(threadProjectOf([{ project: ALPHA, registered: true, status: "succeeded", started: true }, { project: BETA, registered: true, status: "cancelled", started: true }])).toEqual({ kind: "several", projects: [ALPHA, BETA] });
    // A queued or waiting run counts: the thread delegated there.
    expect(threadProjectOf([{ project: BETA, registered: true, status: "queued", started: false }])).toEqual({ kind: "one", project: BETA });
    expect(threadProjectOf([{ project: BETA, registered: true, status: "waiting", started: false }])).toEqual({ kind: "one", project: BETA });
    // Any run that ended without ever starting does not.
    for (const status of ["failed", "cancelled", "interrupted"] as const) {
      expect(threadProjectOf([{ project: ALPHA, registered: true, status: "succeeded", started: true }, { project: BETA, registered: true, status, started: false }])).toEqual({ kind: "one", project: ALPHA });
    }
  });

  it("is read from the stored runs: a delegation cancelled before it started is ignored", () => {
    const runs = openRuns();
    const kept = delegated(runs, ALPHA);
    runs.transition(kept.id, "running");
    const wrong = delegated(runs, BETA);
    runs.transition(wrong.id, "cancelled", { reason: "wrong project" });
    delegated(runs, null);
    expect(threadProject(runs, THREAD)).toEqual({ kind: "one", project: ALPHA });
    expect(threadProject(runs, "other-thread")).toEqual({ kind: "none" });
  });

  it("labels a run as this thread's project, another project, no project, not delegated yet, or names the several projects", () => {
    const projects = registry();
    expect(projectLabel(ALPHA, { kind: "one", project: ALPHA }, projects)).toBe("project: alpha (this thread's project)");
    expect(projectLabel(BETA, { kind: "one", project: ALPHA }, projects)).toBe("project: beta (another project)");
    expect(projectLabel(null, { kind: "one", project: ALPHA }, projects)).toBe("project: no project");
    expect(projectLabel(BETA, { kind: "none" }, projects)).toBe("project: beta (this thread has not delegated in a project yet)");
    expect(projectLabel(BETA, { kind: "several", projects: [ALPHA, BETA] }, projects)).toBe("project: beta (this thread has delegated in several projects: alpha, beta)");
    expect(projectLabel(GONE, { kind: "one", project: ALPHA }, projects)).toBe(`project: ${GONE} (removed) (another project)`);
  });
});

describe("list_runs and get_run name each run's project (4.2)", () => {
  it("opens with the asker's runs per registered project, the thread's project first, and labels each run relative to the asking thread", async () => {
    const runs = openRuns();
    const projects = registry([{ id: ALPHA, name: "alpha" }, { id: BETA, name: "beta" }, { id: "01JDDDDDDDDDDDDDDDDDDDDDDD", name: "empty" }]);
    const mine = delegated(runs, BETA);
    const other = delegated(runs, ALPHA, { requester: { botId: LEAD, threadId: "yesterday" } });
    const none = delegated(runs, null, { requester: { botId: LEAD, threadId: "yesterday" } });
    // Another lead's run is not counted.
    delegated(runs, ALPHA, { requester: { botId: "someone-else", threadId: "x" } });
    const { list } = tools(runs, projects);
    const reply = await list();
    expect(reply.status).toBe(200);
    const text = String(reply.body.text);
    expect(text.split("\n")[0]).toBe("Runs per project (3 runs in all): beta: 1 run · alpha: 1 run · empty: no runs · no project: 1 run");
    expect(text).toContain(`- ${mine.id} · queued · builder · risk normal (default) · project: beta (this thread's project)`);
    expect(text).toContain(`- ${other.id} · queued · builder · risk normal (default) · project: alpha (another project)`);
    expect(text).toContain(`- ${none.id} · queued · builder · risk normal (default) · project: no project`);
    // From a thread that has delegated nowhere yet.
    const fresh = String((await list({}, "fresh-thread")).body.text);
    expect(fresh.split("\n")[0]).toBe("Runs per project (3 runs in all): alpha: 1 run · beta: 1 run · empty: no runs · no project: 1 run");
    expect(fresh).toContain(`${mine.id} · queued · builder · risk normal (default) · project: beta (this thread has not delegated in a project yet)`);
  });

  it("filters by project id or name, and refuses an unknown project with the list", async () => {
    const runs = openRuns();
    const projects = registry();
    const a = delegated(runs, ALPHA);
    const b = delegated(runs, BETA);
    const { list } = tools(runs, projects);
    for (const project of [ALPHA, "alpha"]) {
      const text = String((await list({ project })).body.text);
      expect(text).toContain(a.id);
      expect(text).not.toContain(b.id);
      expect(text).toContain("1 run(s), newest first");
    }
    const refused = await list({ project: "gamma" });
    expect(refused.status).toBe(404);
    expect(String(refused.body.error)).toContain("the registered projects are alpha");
    // The filter leaves the count line whole.
    expect(String((await list({ project: "beta" })).body.text).split("\n")[0]).toBe("Runs per project (2 runs in all): alpha: 1 run · beta: 1 run");
  });

  it("detailed list_runs and get_run add the component and branch; a removed project reads removed", async () => {
    const runs = openRuns();
    const projects = registry();
    const built = delegated(runs, ALPHA, { workspaceId: "ws-1" });
    const loose = delegated(runs, GONE);
    const { list, get } = tools(runs, projects, { "ws-1": { componentId: "app", branch: "hattera/login" } });
    const detailed = String((await list({ responseFormat: "detailed" })).body.text);
    // A removed project is no longer registered, so never the thread's project (4.5).
    expect(detailed).toContain("project: alpha (this thread's project) · component: app · branch: hattera/login");
    expect(detailed).toContain(`project: ${GONE} (removed) (another project)`);
    expect(detailed).toContain("component: none · branch: none (it worked in no workspace)");
    const one = String((await get(built.id, "fresh-thread")).body.text);
    expect(one).toContain("project: alpha (this thread has not delegated in a project yet) · component: app · branch: hattera/login");
    expect(String((await get(loose.id)).body.text)).toContain(`project: ${GONE} (removed)`);
  });

  it("the count line's parts add up to every readable run: no project, and unregistered or removed, have their own parts", () => {
    const counts = new Map<string | null, number>([[ALPHA, 2], [null, 1], [GONE, 1], ["old-name", 2]]);
    expect(projectCountLine(counts, { kind: "one", project: BETA }, registry())).toBe("Runs per project (6 runs in all): beta: no runs · alpha: 2 runs · no project: 1 run · unregistered or removed: 3 runs");
    expect(projectCountLine(new Map(), { kind: "none" }, registry([]))).toBe("Runs per project (no runs in all); no project is registered.");
    expect(projectCountLine(new Map([[null, 2]]), { kind: "none" }, registry([]))).toBe("Runs per project (2 runs in all): no project: 2 runs; no project is registered");
  });

  it("counts, filters and labels by one project per run: a run from before 0072 in a workspace is in its project; a value stored as a name is not matched when read", async () => {
    const runs = openRuns();
    const projects = registry();
    const inWorkspace = delegated(runs, null, { workspaceId: "ws-alpha" });
    const byName = delegated(runs, null);
    storeRaw(byName.id, "beta");
    expect(runs.project(inWorkspace.id)).toBe(ALPHA);
    expect(runs.project(byName.id)).toBe("beta");
    const { list } = tools(runs, projects);
    const text = String((await list({}, "fresh-thread")).body.text);
    expect(text.split("\n")[0]).toBe("Runs per project (2 runs in all): alpha: 1 run · beta: no runs · unregistered or removed: 1 run");
    expect(text).toContain(`${byName.id} · queued · builder · risk normal (default) · project: unregistered: beta (`);
    expect(String((await list({ project: "alpha" })).body.text)).toContain(inWorkspace.id);
    expect(String((await list({ project: BETA })).body.text)).not.toContain(byName.id);
    // The thread's project and the refusals read it the same way: a value
    // that reads unregistered cannot be shown to be the registered project,
    // and is never the thread's project (4.5).
    expect(threadProject(runs, THREAD)).toEqual({ kind: "one", project: ALPHA });
    expect(crossProjectRefusal("related_run", byName.id, BETA, runs.project(byName.id), projects)).toContain("is in project unregistered: beta, and this work is in project beta");
  });

  it("a project removed and another registered under its name: an old run stored under the name reads unregistered and is refused as a link to the new project", () => {
    const runs = openRuns();
    const db = lastHdb!.db;
    const old = delegated(runs, null);
    storeRaw(old.id, "gamma");
    const NEW = `01J${"E".repeat(23)}`;
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, 'gamma', 2)").run(NEW);
    const projects = registry([{ id: ALPHA, name: "alpha" }, { id: BETA, name: "beta" }, { id: NEW, name: "gamma" }]);
    expect(runs.project(old.id)).toBe("gamma");
    expect(projectName(runs.project(old.id)!, projects)).toBe("unregistered: gamma");
    expect(projectLabels(runs, projects, "fresh-thread", [old.id]).get(old.id)).toBe("project: unregistered: gamma (this thread has not delegated in a project yet)");
    expect(linkRefusal({ runs, projects }, { relatedRun: old.id }, NEW, null)).toMatch(/is in project unregistered: gamma, and this work is in project gamma/);
    expect(linkRefusal({ runs, projects }, {}, NEW, old)).toMatch(/^previous_run .* is in project unregistered: gamma, and this work is in project gamma/);
  });

  it("a run inherits only a registered project: an old free value resolves to its project's id, or is not inherited", () => {
    const runs = openRuns();
    const named = delegated(runs, null);
    storeRaw(named.id, "alpha");
    runs.transition(named.id, "cancelled");
    expect(runs.project(delegated(runs, null, { previousRunId: named.id }).id)).toBe(ALPHA);
    const free = delegated(runs, null);
    storeRaw(free.id, "old-name");
    runs.transition(free.id, "cancelled");
    const redo = delegated(runs, null, { previousRunId: free.id });
    expect(runs.project(redo.id)).toBeNull();
    expect(lastHdb!.db.prepare("SELECT 1 FROM run_project WHERE run_id = ?").get(redo.id)).toBeUndefined();
    // A run that fixes a delivered run (0084) takes its project too.
    expect(runs.project(delegated(runs, null, { fixesRunId: named.id }).id)).toBe(ALPHA);
  });
});

describe("the result card, the chain report and list_threads name the project relative to the requesting thread (4.2)", () => {
  it("the result card and the interrupted report carry the run's project line", () => {
    const runs = openRuns();
    const projects = registry();
    delegated(runs, ALPHA);
    const run = delegated(runs, BETA, { requester: { botId: LEAD, threadId: "beta-thread" } });
    const line = requesterProjectLine(runs, projects);
    const result: DelegatedResult = { status: "done", summary: "built", artifacts: [], openQuestions: [], proposedSplit: [] };
    expect(leadReport(run, { result }, { tokens: null, durationMs: null, project: line(run) })).toContain("\nproject: beta (this thread's project)\n");
    const elsewhere = { ...run, requester: { botId: LEAD, threadId: THREAD } };
    expect(leadReport(elsewhere, { result }, { tokens: null, durationMs: null, project: line(elsewhere) })).toContain("project: beta (another project)");
    expect(interruptedReport(run, "crash", null, line(run))).toContain("\nproject: beta (this thread's project)\n");
  });

  it("a delegation's settled result card names the project through createDelegations' projectLine", () => {
    const runs = openRuns();
    const projects = registry();
    const delegations = createDelegations(runs, () => false, Date.now, undefined, requesterProjectLine(runs, projects));
    const run = delegations.open({ botId: "worker", threadId: "worker-thread", requested: { instanceId: "instance-a", model: "model-y" }, audience: ["owner"],
      requester: { botId: LEAD, threadId: THREAD }, project: ALPHA });
    delegations.starting("worker-thread");
    const settled = delegations.settle("worker-thread", { ok: true, reply: "all built", failure: "" });
    expect(run.id).toBeTruthy();
    expect(settled?.reply).toContain("project: alpha (this thread's project)");
  });

  // The end report stands in for the first one (job-reports.ts): what the lead
  // was told there must be here too. Only the run's tokens and time are not:
  // they are no part of the job, and nothing is decided by them.
  it("the chain report says everything the work's first report said", () => {
    const runs = openRuns();
    const line = requesterProjectLine(runs, registry());
    const result: DelegatedResult = {
      status: "unstructured", summary: "SUMMARY", artifacts: ["ARTIFACT"], openQuestions: ["QUESTION"], proposedSplit: [{ title: "SPLIT", goal: "GOAL" }],
      workspace: { workspaceId: "ws1", branch: "BRANCH", headSha: "a".repeat(40), baseSha: "b".repeat(40), purpose: "slice", diff: { files: 2, added: 3, removed: 1 } },
    };
    const work = { ...delegated(runs, ALPHA, { requester: { botId: LEAD, threadId: THREAD } }), workspaceId: "ws1", result };
    const chain = { id: work.id, workRunId: work.id, anchorRunId: work.id, state: "passed", risk: "normal", round: 1, rounds: 1, sampled: false, endReason: "approved" } as unknown as ReviewChain;
    const first = leadReport(work, { result }, { tokens: { input: 1, output: 1 }, durationMs: 1, project: line(work) });
    const end = chainReport(chain, { get: () => work, reviewedByAnother: () => true, changedChecks: () => null, leadJudges: () => null }, [], [], null, line);
    for (const said of ["SUMMARY", "ARTIFACT", "QUESTION", "SPLIT", "GOAL", "BRANCH", work.id, line(work), "model: ", "the worker ended without submit_result"]) {
      expect(first).toContain(said);
      expect(end).toContain(said);
    }
  });

  it("the chain report names the reviewed work's project", () => {
    const runs = openRuns();
    const projects = registry();
    const work = delegated(runs, ALPHA, { requester: { botId: LEAD, threadId: "elsewhere" } });
    delegated(runs, BETA);
    const chain = { id: work.id, workRunId: work.id, anchorRunId: work.id, state: "passed", risk: "normal", round: 0, rounds: 2, sampled: false, endReason: "passed" } as unknown as ReviewChain;
    const lead = { ...work, requester: { botId: LEAD, threadId: THREAD } };
    const report = chainReport(chain, { get: () => lead, reviewedByAnother: () => false, changedChecks: () => null, leadJudges: () => null }, [], [], null, requesterProjectLine(runs, projects));
    expect(report.split("\n")[1]).toBe("project: alpha (another project)");
  });

  it("list_threads labels each thread a delegated run owns, relative to the asking thread", () => {
    const runs = openRuns();
    const projects = registry();
    const a = delegated(runs, ALPHA);
    const b = delegated(runs, BETA, { requester: { botId: LEAD, threadId: "other" } });
    const labels = threadLabels(runs, projects, THREAD, [a.threadId!, b.threadId!, "a-plain-thread"]);
    expect(labels).toEqual(new Map([[a.threadId!, "project: alpha (this thread's project)"], [b.threadId!, "project: beta (another project)"]]));
  });

  it("check_delegation finds a task's delegated run by its running thread, else by the task record that opened it", () => {
    const runs = openRuns();
    const projects = registry();
    const a = delegated(runs, ALPHA);
    const tasks = [{ threadId: "plain", openedBy: { delegationId: "task-plain" } }, { threadId: a.threadId!, openedBy: { delegationId: "task-a" } }];
    expect(taskProject(runs, projects, THREAD, "task-a", tasks)).toEqual({ project: "project: alpha (this thread's project)" });
    expect(taskProject(runs, projects, "other", "task-x", [], a.threadId!)).toEqual({ project: "project: alpha (this thread has not delegated in a project yet)" });
    expect(taskProject(runs, projects, THREAD, "task-plain", tasks)).toEqual({});
    expect(taskProject(runs, projects, THREAD, "task-unknown", tasks)).toEqual({});
  });
});

describe("links across projects are refused (4.3)", () => {
  const spineOf = (runs: RunStore) => ({ runs, projects: registry() });

  it("refuses previous_run, related_run and fixes_related in another project, naming both projects", () => {
    const runs = openRuns();
    const old = delegated(runs, ALPHA);
    runs.transition(old.id, "running");
    runs.transition(old.id, "succeeded", { result: { status: "done", summary: "x", artifacts: [], openQuestions: [], proposedSplit: [] } });
    const spine = spineOf(runs);
    expect(linkRefusal(spine, {}, BETA, old)).toBe(`previous_run ${old.id} is in project alpha, and this work is in project beta: a run counts only in its own project. Name a run of beta, or leave previous_run out and delegate the work in beta afresh.`);
    expect(linkRefusal(spine, { relatedRun: old.id }, BETA, null)).toMatch(new RegExp(`^related_run ${old.id} is in project alpha, and this work is in project beta`));
    expect(linkRefusal(spine, { relatedRun: old.id, fixesRelated: true }, BETA, null)).toMatch(new RegExp(`^related_run \\(fixes_related\\) ${old.id} is in project alpha, and this work is in project beta`));
    expect(linkRefusal(spine, { relatedRun: old.id }, ALPHA, old)).toBeNull();
  });

  it("allows a link when either side has no project: a redo in no project inherits its run's project, and its related_run is checked against that", () => {
    const runs = openRuns();
    const spine = spineOf(runs);
    const old = delegated(runs, ALPHA);
    const loose = delegated(runs, null);
    const other = delegated(runs, BETA);
    expect(linkRefusal(spine, {}, null, old)).toBeNull();
    expect(linkRefusal(spine, { relatedRun: loose.id }, BETA, null)).toBeNull();
    expect(linkRefusal(spine, { relatedRun: old.id }, null, null)).toBeNull();
    // A redo of an alpha run with no project of its own is in alpha.
    expect(linkRefusal(spine, { relatedRun: other.id }, null, old)).toMatch(/is in project beta, and this work is in project alpha/);
    // The run store gives the redo its previous run's project.
    runs.transition(old.id, "cancelled");
    const redo = delegated(runs, null, { previousRunId: old.id });
    expect(runs.project(redo.id)).toBe(ALPHA);
  });

  it("the same rule covers room asks: a fix mark refused across the asking thread's project", () => {
    const runs = openRuns();
    const projects = registry();
    const alpha = delegated(runs, ALPHA, { requester: { botId: LEAD, threadId: "room-thread" } });
    const beta = delegated(runs, BETA, { requester: { botId: LEAD, threadId: "elsewhere" } });
    expect(askFixRefusal(runs, projects, "room-thread", alpha.id)).toBeNull();
    expect(askFixRefusal(runs, projects, "room-thread", beta.id)).toMatch(new RegExp(`^related_run \\(fixes_related\\) ${beta.id} is in project beta, and this work is in project alpha`));
    // A thread that has delegated in no project yet may name any run.
    expect(askFixRefusal(runs, projects, "new-room-thread", beta.id)).toBeNull();
    // A thread in several projects may name a run of any of them, and no other.
    delegated(runs, BETA, { requester: { botId: LEAD, threadId: "room-thread" } });
    expect(askFixRefusal(runs, projects, "room-thread", beta.id)).toBeNull();
    const gone = delegated(runs, GONE, { requester: { botId: LEAD, threadId: "elsewhere" } });
    expect(askFixRefusal(runs, projects, "room-thread", gone.id)).toMatch(/is in project .* \(removed\), and this thread works in alpha, beta/);
  });

  it("names projects in the refusal at display, the removed and unregistered ones too", () => {
    expect(crossProjectRefusal("previous_run", "r1", ALPHA, GONE, registry())).toContain(`is in project ${GONE} (removed), and this work is in project alpha`);
    expect(crossProjectRefusal("related_run", "r1", ALPHA, "old-name", registry())).toContain("is in project unregistered: old-name, and this work is in project alpha");
  });
});

describe("the project memory files a batch of turns under (4.5)", () => {
  const run = (project: string | null, askedIn: string | null, extra: Partial<ThreadRun> = {}): ThreadRun => ({ project, registered: project !== null, status: "succeeded", started: true, askedIn, ...extra });
  const FOLDER = "01JFFFFFFFFFFFFFFFFFFFFFFF";
  const batch = (...ids: string[]) => new Set(ids);

  it("is the one registered project of the runs the batch's own messages asked for, else none", () => {
    expect(knowledgeProjectOf(null, [run(BETA, "m1"), run(ALPHA, "m3")], batch("m3", "m4"))).toBe(ALPHA);
    // The batch delegated nowhere: none, also in a thread that works in one project.
    expect(knowledgeProjectOf(null, [run(ALPHA, "m1")], batch("m3"))).toBeNull();
    // In several projects within the batch: none.
    expect(knowledgeProjectOf(null, [run(ALPHA, "m3"), run(BETA, "m4")], batch("m3", "m4"))).toBeNull();
    expect(knowledgeProjectOf(null, [], batch("m3"))).toBeNull();
  });

  it("never counts a run no person's message asked for (a review or rework step), nor one stopped before it started", () => {
    expect(knowledgeProjectOf(null, [run(BETA, "m3"), run(ALPHA, null)], batch("m3"))).toBe(BETA);
    expect(knowledgeProjectOf(null, [run(ALPHA, null)], batch("m3"))).toBeNull();
    expect(knowledgeProjectOf(null, [run(ALPHA, "m3"), run(BETA, "m3", { status: "cancelled", started: false })], batch("m3"))).toBe(ALPHA);
  });

  it("never returns a legacy value that names no registered project", () => {
    const legacy = run("hattera-old", "m3", { registered: false });
    expect(knowledgeProjectOf(null, [legacy], batch("m3"))).toBeNull();
    expect(threadProjectOf([legacy])).toEqual({ kind: "none" });
    expect(threadProjectOf([legacy, run(ALPHA, "m4")])).toEqual({ kind: "one", project: ALPHA });
  });

  it("is the conversation's folder project whenever there is one", () => {
    expect(knowledgeProjectOf(FOLDER, [run(ALPHA, "m3")], batch("m3"))).toBe(FOLDER);
    expect(sessionProjectOf(FOLDER, [run(ALPHA, "m3")])).toBe(FOLDER);
  });

  it("gives a session the project of the thread's latest delegation that counts, read from the stored runs", () => {
    const runs = openRuns();
    const session = () => sessionProjectOf(null, runs.threadRunProjects(THREAD));
    expect(session()).toBeNull();
    // S6: a delegation to the wrong project, cancelled before it started: back to none.
    const mistaken = delegated(runs, ALPHA, { requesterTurnId: "t1" });
    expect(session()).toBe(ALPHA);
    runs.transition(mistaken.id, "cancelled");
    expect(session()).toBeNull();
    // A, then B: the session moves to B.
    const first = delegated(runs, ALPHA, { requesterTurnId: "t2" });
    runs.transition(first.id, "running");
    expect(session()).toBe(ALPHA);
    delegated(runs, BETA, { requesterTurnId: "t3" });
    expect(session()).toBe(BETA);
    // A run no person's turn asked for (a review of the alpha work) never moves it.
    delegated(runs, ALPHA, { parentRunId: first.id });
    expect(session()).toBe(BETA);
  });

  it("reads each run's asking turn and whether its project is registered from the store, and only a person's delegation keeps a turn", () => {
    const runs = openRuns();
    delegated(runs, ALPHA, { requesterTurnId: "m1" });
    storeRaw(delegated(runs, null, { requesterTurnId: "m2" }).id, "hattera-old");
    // A review step of a run, asked for in the lead's thread: no turn.
    const parent = delegated(runs, ALPHA);
    runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "reviewer", parentRunId: parent.id,
      threadId: "review-1", sessionKey: "review-1", requester: { botId: LEAD, threadId: THREAD } });
    const sorted = (rows: unknown[][]) => rows.map((row) => JSON.stringify(row)).sort();
    expect(sorted(runs.threadRunProjects(THREAD).map((entry) => [entry.project, entry.registered, entry.askedIn]))).toEqual(sorted([
      [ALPHA, true, "m1"], ["hattera-old", false, "m2"], [ALPHA, true, null], [ALPHA, true, null],
    ]));
    const deps = { folder: () => null, runs };
    expect(flushProjectOf(deps, { botId: LEAD, threadId: THREAD, turnIds: ["m1"] })).toBe(ALPHA);
    expect(flushProjectOf(deps, { botId: LEAD, threadId: THREAD, turnIds: ["m2"] })).toBeNull();
    expect(flushProjectOf({ folder: () => BETA, runs }, { botId: LEAD, threadId: THREAD, turnIds: ["m1"] })).toBe(BETA);
  });
});
