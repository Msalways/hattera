// A made-up person with four agent tools and a stand-in model, behind the
// real route table on a bare node:http server. No Hattera server is started
// and no tool of this computer is read.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { SetupFoundView, SetupState } from "../../shared/bring-setup.ts";
import { aboutMeRuleHome } from "../bring-setup/rule-homes.ts";
import { createSetupService, type SetupServiceDeps } from "../bring-setup/service.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBringSetupRoutes, type BringSetupRouteDeps } from "../routes/bring-setup.ts";
import { dispatchRoutes } from "../routes/table.ts";

const servers: Server[] = [];
/** Closes what was started; for a test's afterEach. */
export const closeSetupServers = async () => { await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done)))); };

const FILES: Record<string, string> = {
  // Four tools that say some of the same, and some that does not go together.
  ".claude/CLAUDE.md": "# Style\n\n- Answer in short sentences.\n- ALWAYS!!! use metric UNITS\n- Never book a trip before asking, except under 50 euro.",
  ".claude/skills/report/SKILL.md": "---\nname: report\ndescription: Reports\n---\nRun `scripts/make.sh` every Friday.", ".claude/skills/report/scripts/make.sh": "#!/bin/sh\necho report\n",
  // A file with a key in it is never copied, and the skill is no less kept.
  ".claude/skills/report/scripts/send.sh": `curl -H "Authorization: Bearer ${"a1B2c3D4e5F6g7H8i9J0k1L2"}" https://x.y\n`,
  ".codex/AGENTS.md": "- Answer in short sentences.\n- Write dates as 3 May 2027.", ".codex/prompts/trip.md": "Plan a trip to $ARGUMENTS.",
  ".codex/memories/hotels.md": "They like small hotels.",
  ".gemini/GEMINI.md": "- Write dates as 4 May 2027.\n- Be kind.",
  "shop/.cursor/rules/prices.mdc": "---\nalwaysApply: true\n---\nPrices in cents.",
};
export const treeOf = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => { const path = join(entry.parentPath, entry.name); return `${path} ${statSync(path).mtimeMs} ${readFileSync(path, "utf8")}`; }).sort();

/** Rewords what it is told to, and loses the exception when asked to. */
const standIn = async (prompt: string) => {
  const given = JSON.parse(prompt.slice(prompt.indexOf("\n[") + 1, prompt.lastIndexOf("\n]") + 2)) as Record<string, any>[];
  const says: Record<string, string> = { "ALWAYS!!! use metric UNITS": "Always use metric units.", "Never book a trip before asking, except under 50 euro.": "Ask before every trip over 50 euro.", Reports: "Reports: use this on Fridays." };
  if (prompt.includes("Find pairs")) return "{\"pairs\":[]}";
  if (prompt.startsWith("Compare")) return JSON.stringify({ pieces: given.map(({ n, A, B }) => ({ n, old: A.map(({ part, text }: any) => ({ part, verdict: text.includes("except") ? "weaker" : "same" })), new: B.map(({ part }: any) => ({ part, verdict: "supported" })) })) });
  if (prompt.startsWith("Repair")) return JSON.stringify({ pieces: given.map(({ n, text }) => ({ n, text: says[text], parts: [{ was: text, now: says[text] }] })) });
  return JSON.stringify({ pieces: given.map(({ n, text }) => ({ n, defects: says[text] ? [{ kind: "shouting", words: text }] : [] })) });
};

export async function startSetup(more: Partial<SetupServiceDeps> = {}, routes: Partial<BringSetupRouteDeps> = {}) {
  const home = mkdtempSync(join(tmpdir(), "setup-route-home-"));
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
  chmodSync(join(home, ".claude/skills/report/scripts/make.sh"), 0o755);
  const dataDir = mkdtempSync(join(tmpdir(), "setup-route-data-"));
  const libraryRoot = join(dataDir, "skills-library");
  let about = "I live in Utrecht.";
  let library = false;
  const home_ = aboutMeRuleHome({ read: () => about, save: (text) => { about = text; } });
  const deps: SetupServiceDeps = {
    dataDir, libraryRoot, home, env: {}, projects: () => [{ name: "Shop", folders: [join(home, "shop")] }], rules: () => ({ now: home_, all: [home_] }), skillsKept: () => { library = true; },
    models: async () => [{ instanceId: "one", engine: "One", model: "m", label: "M", paid: "plan", price: null }], ask: (_choice, prompt) => standIn(prompt), log: () => {}, ...more,
  };
  let auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
  const service = createSetupService(deps);
  const table = [createBringSetupRoutes({ setup: () => service, fromBot: (req) => req.headers.authorization === "Bearer bot", widenRefused: () => false, ...routes })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (!await dispatchRoutes(table, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
    } catch (error) { json(res, 500, { error: String(error) }); }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bring-setup`;
  const call = async <T>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T & { error?: string } }> => {
    // node:http, not fetch: a browser-like test replaces fetch with its own.
    return new Promise((done, fail) => {
      const sent = request(base + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => done({ status: response.statusCode!, body: JSON.parse(text) as T & { error?: string } })).on("error", fail);
      });
      sent.on("error", fail).end(body === undefined ? undefined : JSON.stringify(body));
    });
  };
  const finished = async () => {
    for (let round = 0; round < 200; round += 1) {
      const { body } = await call<SetupState>("");
      if (body.run?.state !== "running") return body.run!;
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error("the rewrite did not end");
  };
  return { home, dataDir, libraryRoot, deps, call, finished, about: () => about, library: () => library, as: (next: RequestAuth) => { auth = next; } };
}
export const everything = ({ plan }: SetupFoundView) => [...plan.rules, ...plan.skills, ...plan.notes].map((entry) => entry.id);
