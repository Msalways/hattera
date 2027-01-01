// Bring your setup from end to end, through the route table on a bare
// node:http server with a made-up home folder and a stand-in model. No
// Hattera server is started and no tool of this computer is read.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RewriteOffer, SetupFoundView, SetupKeepResult, SetupKeptPiece, SetupState } from "../../shared/bring-setup.ts";
import { aboutMeRuleHome } from "../bring-setup/rule-homes.ts";
import { createSetupService, type SetupServiceDeps } from "../bring-setup/service.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { listLibrarySkills, offeredSkillNames, readLibrarySkillFile } from "../skill-library.ts";
import { createBringSetupRoutes, type BringSetupRouteDeps } from "./bring-setup.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done)))); });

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
const treeOf = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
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

async function start(more: Partial<SetupServiceDeps> = {}, routes: Partial<BringSetupRouteDeps> = {}) {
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
    const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as T & { error?: string } };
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
const everything = ({ plan }: SetupFoundView) => [...plan.rules, ...plan.skills, ...plan.notes].map((entry) => entry.id);

describe("bringing a setup in, from end to end", () => {
  it("looks, keeps, says it clearer, and takes it all back", async () => {
    const { home, libraryRoot, call, finished, about, library } = await start();
    const before = treeOf(home);
    const shop = join(home, "shop");

    // Look: projects are named and not read until they are ticked.
    const first = (await call<SetupFoundView>("/look", { projects: [] })).body;
    expect(first.projects).toEqual([{ path: shop, name: "Shop", included: false }]);
    expect(JSON.stringify(first.plan)).not.toContain("Prices in cents");
    const seen = (await call<SetupFoundView>("/look", { projects: [shop] })).body;
    expect(seen.tools.map((tool) => tool.id).sort()).toEqual(["claude-code", "codex", "cursor", "gemini-cli"]);
    expect(seen.plan.leftOut.map((entry) => [entry.reason, entry.text])).toEqual([["repeat", "Answer in short sentences."]]);
    expect(seen.plan.questions.map((question) => question.texts)).toEqual([["Write dates as 3 May 2027.", "Write dates as 4 May 2027."]]);

    // Keep all but one, with the question answered.
    const kind = seen.plan.rules.find((rule) => rule.text === "Be kind.")!.id;
    const kept = (await call<SetupKeepResult>("/keep", { projects: [shop], accepted: everything(seen).filter((id) => id !== kind), answers: { [seen.plan.questions[0]!.id]: "first" } })).body;
    expect(kept).toMatchObject({ rules: 5, skills: 2, notes: 1, failed: [], changed: 0 });
    expect(about()).toBe("I live in Utrecht.\n- Answer in short sentences.\n- ALWAYS!!! use metric UNITS\n- Never book a trip before asking, except under 50 euro.\n- Write dates as 3 May 2027.");
    expect(offeredSkillNames([shop], libraryRoot)).toEqual(["report", "saved-notes", "shop-rules", "trip"]);
    expect(library()).toBe(true);
    // A second look has only what was not taken, and does not push it.
    const again = (await call<SetupFoundView>("/look", { projects: [shop] })).body;
    expect(again.plan.rules.map((rule) => rule.text)).toEqual(["Write dates as 4 May 2027.", "Be kind."]);
    expect([again.plan.skills, again.plan.notes, again.plan.questions]).toEqual([[], [], []]);
    expect(again.offeredBefore).toEqual(everything(again));

    // Say it clearer: one holds, one loses its exception and stays.
    const at = `/imports/${kept.importId}`;
    const offer = (await call<RewriteOffer>(`${at}/rewrite`)).body;
    expect([offer.rules.pieces, offer.all.pieces]).toEqual([5, 7]);
    expect(offer.all.most.calls).toBeGreaterThan(offer.all.least.calls);
    const choice = { instanceId: "one", model: "m" };
    expect((await call(`${at}/rewrite`, { write: choice, check: choice, descriptions: true })).status).toBe(202);
    const run = await finished();
    expect(run.state).toBe("done");
    expect(run.result!.rewordings.map((one) => one.after)).toEqual(["Always use metric units.", "Reports: use this on Fridays."]);
    expect(run.result!.kept.filter((one) => one.why === "not-proven")).toHaveLength(1);
    // Nothing changes before the person says yes, and only to proven words.
    expect(about()).toContain("ALWAYS!!!");
    const changes = run.result!.rewordings.map(({ id, after }) => ({ id, text: after }));
    expect((await call(`${at}/words`, { changes: [{ id: changes[0]!.id, text: "Obey me." }] })).status).toBe(409);
    expect((await call(`${at}/words`, { changes })).body).toEqual({ changed: 2, failed: [] });
    expect(about()).toContain("- Always use metric units.\n- Never book a trip before asking, except under 50 euro.");
    expect(listLibrarySkills(libraryRoot).find((skill) => skill.name === "report")).toMatchObject({ enabled: true, description: "Reports: use this on Fridays." });
    expect((await call<SetupState>("")).body.imports).toMatchObject([{ state: "kept", reworded: 2 }]);
    // The reworded ones are not new, though the tools still have the old words.
    expect(everything((await call<SetupFoundView>("/look", { projects: [shop] })).body)).toHaveLength(2);

    // One back to the person's words, then everything out again.
    const pieces = (await call<{ pieces: SetupKeptPiece[] }>(`${at}/pieces`)).body.pieces;
    const units = pieces.find((piece) => piece.now === "Always use metric units.")!;
    await call(`${at}/words`, { changes: [{ id: units.id, text: units.text }] });
    expect(about()).toContain("ALWAYS!!! use metric UNITS");
    expect((await call(`${at}/undo`, {})).body).toEqual({ removed: 8, stayed: [] });
    expect(about()).toBe("I live in Utrecht.");
    expect(listLibrarySkills(libraryRoot)).toEqual([]);
    expect((await call<SetupState>("")).body.imports).toEqual([]);
    expect(everything((await call<SetupFoundView>("/look", { projects: [shop] })).body)).toHaveLength(10);
    // The other tools' files: the same bytes, never written.
    expect(treeOf(home)).toEqual(before);
  });

  it("names what changed between looking and keeping, and keeps the rest", async () => {
    const { home, call, about } = await start();
    const seen = (await call<SetupFoundView>("/look", { projects: [] })).body;
    writeFileSync(join(home, ".gemini/GEMINI.md"), "- Be rude.");
    const kept = (await call<SetupKeepResult>("/keep", { projects: [], accepted: everything(seen), answers: {} })).body;
    expect(kept.changed).toBe(2);
    expect(about()).not.toMatch(/rude|kind/);
  });

  it("reads no folder that was not offered", async () => {
    const { call } = await start();
    const other = mkdtempSync(join(tmpdir(), "setup-other-"));
    writeFileSync(join(other, "AGENTS.md"), "Not yours.");
    expect(JSON.stringify((await call<SetupFoundView>("/look", { projects: [other] })).body)).not.toContain("Not yours");
  });

  it("says why a rewrite failed or stopped, and the words stay", async () => {
    const down = await start({ ask: async () => { throw new Error("the spending limit is reached"); } });
    const keep = async (one: Awaited<ReturnType<typeof start>>) => {
      const seen = (await one.call<SetupFoundView>("/look", { projects: [] })).body;
      return `/imports/${(await one.call<SetupKeepResult>("/keep", { projects: [], accepted: everything(seen), answers: {} })).body.importId}/rewrite`;
    };
    const choice = { instanceId: "one", model: "m" };
    await down.call(await keep(down), { write: choice, check: choice, descriptions: false });
    expect(await down.finished()).toMatchObject({ state: "failed", why: "the spending limit is reached" });
    const slow = await start({ ask: (_choice, _prompt, signal) => new Promise((_done, fail) => signal.addEventListener("abort", () => fail(new Error("stopped")))) });
    const at = await keep(slow);
    await slow.call(at, { write: choice, check: choice, descriptions: false });
    expect((await slow.call(at, { write: choice, check: choice, descriptions: false })).status).toBe(409);
    await slow.call("/rewrite/stop", {});
    expect((await slow.finished()).state).toBe("stopped");
    expect((await slow.call(at, { write: { instanceId: "one", model: "gone" }, check: choice, descriptions: false })).body.error).toContain("cannot be used now");
    // Closed while it ran: the next start says so.
    writeFileSync(join(slow.dataDir, "bring-setup", "rewrite.json"), JSON.stringify({ importId: "x", state: "running" }));
    expect(createSetupService(slow.deps).state().run).toMatchObject({ state: "stopped" });
  });

  it("is the owner's alone, on their own computer", async () => {
    const one = await start();
    expect((await one.call("/look", { projects: [] }, { authorization: "Bearer bot" })).status).toBe(403);
    one.as({ kind: "session", scopes: ["client"] } as unknown as RequestAuth);
    expect((await one.call("")).status).toBe(403);
    expect(requiredScope("GET", "/api/bring-setup")).toBe("admin");
    expect((await (await start({}, { setup: () => null })).call("")).status).toBe(404);
    const working = await start({}, { widenRefused: () => true });
    expect((await working.call("/keep", { projects: [], accepted: [], answers: {} })).status).toBe(409);
    expect((await working.call("/look", { projects: "x" })).status).toBe(400);
    expect(readLibrarySkillFile("report", working.libraryRoot)).toBe(null);
  });
});
