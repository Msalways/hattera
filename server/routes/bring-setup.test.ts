// Bring your setup from end to end, through the route table, with a made-up
// person (testing/setup-person.ts).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RewriteOffer, SetupFoundView, SetupKeepResult, SetupKeptPiece, SetupState } from "../../shared/bring-setup.ts";
import { createSetupService } from "../bring-setup/service.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { listLibrarySkills, offeredSkillNames, readLibrarySkillFile } from "../skill-library.ts";
import { closeSetupServers, everything, startSetup as start, treeOf } from "../testing/setup-person.ts";

afterEach(closeSetupServers);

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
