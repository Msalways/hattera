// Setups B to E: a Hattera of its own for every run, started from this
// checkout's source, with real engines.
//
// The server never touches the owner's Hattera: its home, data folder, local
// app folder and ports are its own, all inside the run's temporary folder.
// Only the engines read the owner's sign-ins, through the environment of
// their instances, as evals/live/cross-provider-routing.live.ts does.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assertMayStartServer } from "../../../scripts/testing/may-start-servers.mjs";
import { removeTempDir, waitForExit } from "../../../server/testing/cleanup.ts";
import { waitForServerReady } from "../../../server/testing/server-ready.ts";
import { LEVELS, type PoolEntry, type PoolKey, type PoolResponse } from "../../../shared/routing.ts";
import type { UsageRow } from "../../../server/usage-ledger.ts";
import { git, JOBS, OWNER, requests, type Job } from "./app.ts";
import { ownEnv } from "./claude-alone.ts";
import { commitAll, EFFORT, measure, MODEL, newFolder, RESULTS, ROOT, say, sleep, type Row, type Setup } from "./run.ts";

/** The levels of the routed setups. The Claude models are placed by hand, one
 * per level; another account's models go where Hattera's own draft puts them. */
const CLAUDE_LEVELS = { hard: "claude-opus-5-6", normal: MODEL, very_easy: "claude-haiku-5-5" } as const;

/** What each bot is told it is for, as an owner writes it: a bot with only a
 * title is no fair test of its role. The same for every setup and every round
 * that is compared. */
const ROLES = {
  chief: `You lead this team and answer for its result. Understand what the person wants before anything starts. Decide how the work is best divided, and give each piece to the teammate whose role fits it, with everything they need to do it well. They do not see your conversation. Judge what comes back against what the person asked for, not against what a teammate says about it. Do not redo their work yourself. When all of it holds together, tell the person what they have now and what they should know about it.`,
  builder: `You build what you are asked for, completely and simply. Read the request and what is already there before you change anything, and follow how it is done there. Think of what a person would really do with the result: empty input, odd input, the same thing twice, two things at once. Test what you built, and test the cases that are easy to get wrong. Keep to what was asked. Report what you did, how you know it works, and what you are not sure of.`,
  verifier: `You check finished work before a person relies on it. Compare it with what was asked, point by point. Then try to break it: use it the way a person would, and try the edges its maker may not have thought of. Do not take the maker's word or the maker's tests as proof. Report only what you can show, with the exact case, what happens and what should happen, and say which of it matters. You do not fix it. If it is sound, say so plainly.`,
} as const;

const REQUEST_LIMIT_MS = 60 * 60_000;
const POLL_MS = 5_000;
/** How long nothing may be going on before a request counts as finished: a
 * teammate's result wakes the lead a moment after the teammate ends. */
const QUIET_MS = 45_000;
/** Work that waits while every bot is idle, for this long, waits on a person
 * who is not there. */
const STUCK_MS = 10 * 60_000;

const freePort = async (): Promise<number> => {
  const free = (port: number) => new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
  for (let tries = 0; tries < 50; tries += 1) {
    const port = 21_000 + Math.floor(Math.random() * 4_000);
    if (await free(port) && await free(port + 1)) return port;
  }
  throw new Error("no free ports for a Hattera server");
};

interface Server {
  api(method: string, path: string, body?: unknown): Promise<any>;
  query(sql: string): any[];
  ledger(): UsageRow[];
  stop(): Promise<void>;
}

async function startServer(root: string, routing: boolean, engines: readonly string[], log: string): Promise<Server> {
  assertMayStartServer("a Hattera server");
  const home = join(root, "home");
  const data = join(root, "data");
  const local = join(home, "AppData", "Local");
  for (const folder of [data, local]) mkdirSync(folder, { recursive: true });
  const real = homedir();
  const signedIn: Record<string, string> = { HOME: real, USERPROFILE: real };
  for (const name of ["APPDATA", "LOCALAPPDATA"]) if (process.env[name]) signedIn[name] = process.env[name];
  const DRIVERS: Record<string, unknown> = {
    claude: { driver: "claudeAgent", displayName: "Claude", environment: signedIn },
    codex: { driver: "codex", displayName: "Codex", environment: signedIn },
    // No sign-in and no config of the owner's: only its free models run.
    opencode: { driver: "opencodeGo", displayName: "OpenCode", environment: { HOME: home, USERPROFILE: home, LOCALAPPDATA: local, OPENCODE_API_KEY: "" } },
  };
  writeFileSync(join(data, "config.json"), JSON.stringify({
    // The automatic checks are short turns of their own at moments nobody
    // chose; the one a writer needs is asked for below.
    features: { routingSpine: routing, enforcementAutoCheck: false, authAutoCheck: false },
    instances: Object.fromEntries(engines.map((id) => [id, DRIVERS[id]])),
  }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  mkdirSync(join(RESULTS, "logs"), { recursive: true });
  const written = createWriteStream(log);
  let tail = "";
  const child: ChildProcess = spawn(process.execPath, [join(ROOT, "server", "index.ts")], {
    cwd: ROOT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...ownEnv(), HOME: home, USERPROFILE: home, LOCALAPPDATA: local, OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_LOOPBACK_TRUST: "owner" },
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => {
    written.write(chunk);
    tail = (tail + String(chunk)).slice(-4_000);
  });
  const stop = async () => {
    // The whole tree on Windows, or an engine's process is left behind.
    if (process.platform === "win32" && child.exitCode === null) {
      try {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch { /* it had ended */ }
    }
    await waitForExit(child, { signal: "SIGTERM" });
    written.end();
  };
  try {
    await waitForServerReady(child, base, { output: () => tail });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    async api(method, path, body) {
      const response = await fetch(base + path, { method, signal: AbortSignal.timeout(200_000),
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 600)}`);
      return text ? JSON.parse(text) : null;
    },
    query(sql) {
      const db = new DatabaseSync(join(data, "hattera.db"), { readOnly: true });
      try {
        return db.prepare(sql).all();
      } finally {
        db.close();
      }
    },
    ledger() {
      const folder = join(data, "usage");
      return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readFileSync(join(folder, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as UsageRow)) : [];
    },
    stop,
  };
}

type Bot = { id: string; name: string; threadId: string; busy?: boolean; tasks?: Array<{ threadId: string; busy?: boolean; waitingForTeammates?: boolean }> };
const botsOf = async (server: Server): Promise<Bot[]> => (await server.api("GET", "/api/bots?messages=0")).bots;

async function makeBot(server: Server, name: string, cwd: string, extra: Record<string, unknown> = {}, soul?: string): Promise<Bot> {
  const { bot } = await server.api("POST", "/api/bots", { name, cwd, modelSelection: { instanceId: "claude", model: MODEL, effort: EFFORT }, ...extra });
  // Nobody is there to approve: the bots run in Auto, as in the first audit.
  await server.api("PATCH", `/api/bots/${bot.id}`, { cwd, autoApprove: true, ...(soul ? { soul } : {}) });
  return (await botsOf(server)).find((found) => found.id === bot.id)!;
}

/** The owner's choices for routing: levels, roles, the lead's model, the
 * project and its test command. Everything that can fail does so here, before
 * a bot is asked for anything. */
async function setUpRouting(server: Server, setup: Setup, job: Job, engines: readonly string[], team: { chief: Bot; builder: Bot; verifier: Bot }, app: string): Promise<unknown> {
  const readPool = async () => (await server.api("GET", "/api/routing/pool")) as PoolResponse;
  let pool = await readPool();
  const missing = () => engines.filter((id) => !pool.entries.some((entry) => entry.instanceId === id && entry.available));
  for (const until = Date.now() + 90_000; missing().length; pool = await readPool()) {
    if (Date.now() > until) {
      // Its free models come and go, and nothing rests on them alone.
      if (missing().every((id) => id === "opencode")) { say(setup, "OpenCode offers no free model now: going on without it"); break; }
      throw new Error(`no model can run on: ${missing().join(", ")}`);
    }
    await sleep(1_000);
  }
  for (const account of pool.accounts.filter((found) => found.needsYes)) await server.api("PATCH", "/api/routing/pool", { accountYes: { instanceId: account.instanceId, yes: true } });
  pool = await readPool();
  const claude = (model: string): PoolEntry => {
    // "default" is whatever Claude Code picks itself, so it is no choice of ours.
    const all = pool.entries.filter((entry) => entry.instanceId === "claude" && entry.model !== "default" && (entry.model === model || entry.resolvesTo === model));
    const found = all.find((entry) => entry.model === model && !entry.variant) ?? all.find((entry) => !entry.variant) ?? all[0];
    if (!found) throw new Error(`Claude does not offer ${model}; it offers ${pool.entries.filter((entry) => entry.instanceId === "claude").map((entry) => entry.model).join(", ")}`);
    return found;
  };
  const groups: Record<string, PoolEntry[]> = Object.fromEntries(LEVELS.map((level) => [level, [] as PoolEntry[]]));
  if (setup === "E") {
    // Hattera suggests a level only for a model that stands in none.
    const same = (entry: PoolKey) => (key: PoolKey) => key.instanceId === entry.instanceId && key.model === entry.model && key.variant === entry.variant;
    for (const entry of pool.entries.filter((found) => found.instanceId === "codex" && found.available && !found.olderThan)) {
      const level = LEVELS.find((name) => pool.groups[name].some(same(entry))) ?? entry.suggestedGroup;
      if (level) groups[level]!.push(entry);
    }
    if (!LEVELS.some((level) => groups[level]!.length)) throw new Error("Hattera's draft places no Codex model");
  }
  for (const [level, model] of Object.entries(CLAUDE_LEVELS)) groups[level]!.push(claude(model));
  if (setup === "E") groups.normal!.push(...pool.entries.filter((entry) => entry.instanceId === "opencode" && entry.available && entry.auth?.value !== "missing"));
  await server.api("PATCH", "/api/routing/pool", { groups: Object.fromEntries(LEVELS.map((level) => [level, groups[level]!.map(({ instanceId, model, variant }) => ({ instanceId, model, variant }))])) });

  await server.api("PATCH", "/api/routing/roles", {
    roles: [{ roleId: "builder", bots: [team.builder.id] }, { roleId: "verifier", bots: [team.verifier.id] }],
    lead: { selection: { instanceId: "claude", model: claude(MODEL).model, effort: EFFORT } },
  });

  // Work that changes files goes only to an engine that asks before each
  // action. Hattera finds out with one short turn per engine.
  const enforcement: Record<string, string> = {};
  for (const id of engines.filter((found) => found !== "opencode")) {
    const { engine } = await server.api("POST", `/api/routing/enforcement/${id}/check`, {});
    enforcement[id] = `${engine?.probe?.result ?? "no result"}${engine?.probe?.detail ? `: ${engine.probe.detail}` : ""}`;
  }
  say(setup, `permission check: ${JSON.stringify(enforcement)}`);
  if (!Object.values(enforcement).some((result) => result.startsWith("pass"))) throw new Error(`routing hands no writing work to any engine here, so nothing was started: ${JSON.stringify(enforcement)}`);

  const registered = await server.api("POST", "/api/projects", { name: JOBS[job].project, components: [{ componentId: "app", path: app, gitDirName: ".git", defaultBranch: "main", commitIdentity: OWNER,
    commands: [{ kind: "test", cmd: ["node", "--test"], cwdRel: "" }] }] });
  const projectId = registered.project.id;
  const component = `/api/projects/${projectId}/components/app`;
  // Hattera has no sandbox for commands on Windows, and with the sandbox on it
  // then runs none, so no check would ever run there.
  if (process.platform === "win32") await server.api("PATCH", component, { sandbox: { on: false, setupNetwork: "none", readable: [] } });
  // A command checks work only after it passed on the default branch.
  await server.api("POST", `${component}/try`, {});
  let tried = await server.api("GET", `${component}/try`);
  for (const until = Date.now() + 90_000; tried.try?.state !== "finished"; tried = await server.api("GET", `${component}/try`)) {
    if (Date.now() > until) throw new Error(`trying the project's test command did not end: ${JSON.stringify(tried).slice(0, 400)}`);
    await sleep(1_000);
  }
  return { levels: Object.fromEntries(LEVELS.map((level) => [level, groups[level]!.map((entry) => `${entry.instanceId}:${entry.model}`)])), enforcement, tried: tried.try };
}

/** Everything routed that has not ended, as text; empty when there is none. */
const unfinished = (server: Server): string[] => [
  ...server.query("SELECT id, status, wait_kind FROM runs WHERE status IN ('queued', 'running', 'waiting', 'suspended', 'paused_by_human')").map((run) => `run ${run.id} ${run.status} ${run.wait_kind ?? ""}`.trim()),
  ...server.query("SELECT key FROM outbox WHERE delivered_at IS NULL AND kind <> 'notify_owner'").map((item) => `message ${item.key}`),
  // A check that waits for a model has no run yet: without it the work is not
  // done, and the run would look cheaper than it is.
  ...server.query("SELECT id, waiting FROM review_chains WHERE state = 'pending'").map((chain) => `the check of ${chain.id}: ${chain.waiting ?? "under way"}`),
];

async function untilDone(server: Server, setup: Setup, lead: Bot, routing: boolean, turnsBefore: number): Promise<{ stopped?: string; lastWords: string }> {
  const started = Date.now();
  let quietSince: number | null = null;
  let stopped: string | undefined;
  let told = 0;
  while (true) {
    await sleep(POLL_MS);
    const bots = await botsOf(server);
    const atWork = bots.filter((bot) => bot.busy || bot.tasks?.some((task) => task.busy || task.waitingForTeammates)).map((bot) => bot.name);
    const open = routing ? unfinished(server) : [];
    const turns = server.ledger().length;
    if (!atWork.length && turns > turnsBefore) quietSince ??= Date.now();
    else quietSince = null;
    const quiet = quietSince === null ? 0 : Date.now() - quietSince;
    if (quiet >= QUIET_MS && !open.length) break;
    if (quiet >= STUCK_MS) {
      stopped = `every bot was idle for ${STUCK_MS / 60_000} minutes with this open: ${open.join("; ")}`;
      break;
    }
    if (Date.now() - started > REQUEST_LIMIT_MS) {
      stopped = `not finished after ${REQUEST_LIMIT_MS / 60_000} minutes: ${[...atWork, ...open].join("; ")}`;
      break;
    }
    if (Date.now() - told > 120_000) {
      told = Date.now();
      say(setup, `${turns - turnsBefore} turns so far; at work: ${atWork.join(", ") || "nobody"}${open.length ? `; open: ${open.length}` : ""}`);
    }
  }
  const { messages } = await server.api("GET", `/api/threads/${lead.threadId}/messages?limit=20`) as { messages: Array<{ role?: string; sender?: string; text?: string }> };
  const last = messages.filter((message) => message.text && message.role !== "user").at(-1);
  if (stopped) say(setup, stopped);
  return { ...(stopped ? { stopped } : {}), lastWords: String(last?.text ?? "").slice(0, 1_500) };
}

/** Where a team left the finished app. Hattera merges routed pieces in a copy
 * of the project, on a branch of its own, and leaves main to the owner; a
 * team without routing works in the project's folder. */
function deliveredBy(server: Server, app: string, routing: boolean): { folder: string; what: string } {
  const own = { folder: app, what: "the project's own folder" };
  if (!routing) return own;
  const folderOf = new Map(git(app, "worktree", "list", "--porcelain").split(/\r?\n\r?\n/).map((block) =>
    [/^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? "", /^worktree (.+)$/m.exec(block)?.[1] ?? ""] as const));
  const copies = server.query("SELECT purpose, branch FROM workspaces WHERE purpose IN ('integration', 'slice') AND branch IS NOT NULL ORDER BY created_at DESC") as Array<{ purpose: string; branch: string }>;
  const ahead = copies.filter(({ branch }) => {
    const folder = folderOf.get(branch);
    return folder && existsSync(folder) && (Number(git(app, "rev-list", "--count", `main..${branch}`)) > 0 || git(folder, "status", "--porcelain").trim() !== "");
  });
  const merged = ahead.find((copy) => copy.purpose === "integration");
  if (merged) return { folder: folderOf.get(merged.branch)!, what: `the merged copy (${merged.branch})` };
  if (git(app, "status", "--porcelain").trim() || (existsSync(join(app, "src")) && !ahead.length)) return own;
  return ahead[0] ? { folder: folderOf.get(ahead[0].branch)!, what: `one piece of ${ahead.length}, never merged (${ahead[0].branch})` } : own;
}

/** The run's own databases, to ask why Hattera chose what it did. Without them
 * the run still counts. */
function keepRecords(root: string, name: string): void {
  const to = join(RESULTS, "databases", name);
  mkdirSync(to, { recursive: true });
  for (const database of ["hattera.db", "messages.db"]) for (const part of ["", "-wal", "-shm"]) {
    const from = join(root, "data", database + part);
    try {
      if (existsSync(from)) copyFileSync(from, join(to, database + part));
    } catch (error) {
      console.error(`${name}: ${database}${part} was not kept: ${String(error)}`);
    }
  }
}

export async function withHattera(setup: Exclude<Setup, "A">, job: Job, label: string, slots: { pause<T>(during: () => Promise<T>): Promise<T> }): Promise<Row> {
  const folders = newFolder(setup, job);
  const routing = setup === "D" || setup === "E";
  const name = `${label}-${job}-${setup}`;
  const engines = setup === "E" ? ["claude", "codex", "opencode"] : ["claude"];
  let server: Server | null = null;
  try {
    const running = server = await startServer(folders.root, routing, engines, join(RESULTS, "logs", `${name}.log`));
    let lead: Bot;
    let texts = requests(job, null);
    let routed: unknown;
    if (setup === "B") lead = await makeBot(running, "Solo", folders.app);
    else {
      lead = await makeBot(running, "Chief", folders.app, { section: "Bench", chiefOfStaff: true }, ROLES.chief);
      const builder = await makeBot(running, "Builder", folders.app, { section: "Bench", title: "Builder" }, ROLES.builder);
      const verifier = await makeBot(running, "Verifier", folders.app, { section: "Bench", title: "Verifier" }, ROLES.verifier);
      texts = requests(job, { builder: builder.name, verifier: verifier.name, folder: folders.app, registered: routing });
      if (routing) routed = await setUpRouting(running, setup, job, engines, { chief: lead, builder, verifier }, folders.app);
    }
    return await measure(setup, job, label, folders, {
      async ask(request) {
        const before = running.ledger().length;
        await running.api("POST", `/api/bots/${lead.id}/messages`, { text: texts[request], threadId: lead.threadId });
        return untilDone(running, setup, lead, routing, before);
      },
      delivered: async () => deliveredBy(running, folders.app, routing),
      accept(folder) {
        commitAll(folder, "Build the app");
        if (folder === folders.app) return;
        // The owner takes the finished copy into main.
        commitAll(folders.app, "Work in the project's folder");
        git(folders.app, "merge", "-q", "--no-edit", "-X", "theirs", git(folder, "rev-parse", "HEAD").trim());
      },
      details: () => ({
        asked: texts,
        routed,
        ledger: running.ledger().map(({ at, botName, threadId, instanceId, model, actualModel, input, output, cachedInput, trigger, runId, promptBytes }) =>
          ({ at, botName, threadId, instanceId, model, actualModel, input, output, cachedInput, trigger: trigger.kind, runId, promptBytes: promptBytes && { stable: promptBytes.stable, volatile: promptBytes.volatile } })),
        ...(routing ? {
          runs: running.query("SELECT r.id, r.kind, r.role_id, r.status, r.review_state, r.risk, r.actual_model, r.previous_run_id, r.created_at, r.updated_at, d.chosen_instance_id, d.chosen_model, d.chosen_tier, d.chosen_by, d.profile_json, d.reason FROM runs r LEFT JOIN route_decisions d ON d.id = r.route_decision_id ORDER BY r.created_at"),
          copies: running.query("SELECT purpose, branch, state, slice_key FROM workspaces ORDER BY created_at"),
        } : {}),
      }),
    }, slots);
  } finally {
    await server?.stop();
    keepRecords(folders.root, name);
    await removeTempDir(folders.root);
  }
}
