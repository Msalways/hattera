// P1-17 acceptance, end to end: the lead's backup list in action on the real
// harness with the routing spine on and fake engines. The lead's constant is
// a fake Claude switched by files; backup 1 signs out; backup 2 is the gated
// engine, whose turns hold until the test releases them.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;
const file = (name: string) => join(h.home, name);
const leadPrompts = () => (existsSync(file("constant.prompts")) ? readFileSync(file("constant.prompts"), "utf8") : "");
const leadRows = () => h.query("SELECT from_json, to_json, source FROM model_changes WHERE scope = 'lead' AND scope_id = 'turn' ORDER BY rowid")
  .map((row) => ({ from: JSON.parse(row.from_json).instanceId, to: JSON.parse(row.to_json).instanceId, source: row.source }));
const notices = async (threadId: string) => (await h.messages(threadId)).map((message) => message.tool?.name ?? "").filter((name: string) => name.startsWith("notice: The lead's model"));
/** The constant's account runs into its usage limit, reset at `resetsAt`. */
const hitLimit = (resetsAt: number) => {
  writeFileSync(file("constant.mode"), "usage-limit");
  writeFileSync(file("constant.limit"), JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: Math.ceil(resetsAt / 1000) }));
};
const limitedUntil = () => h.query("SELECT limited_until FROM quota_state WHERE account = 'constant' AND window = 'limit' AND limited = 1")[0]?.limited_until ?? null;

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-lead-",
    seededInstances: 3,
    instances: (home) => {
      writeFileSync(join(home, "backup.auth"), "in");
      return {
        constant: { driver: "claudeAgent", displayName: "Lead fixture", environment: {
          FAKE_CLAUDE_MODE_FILE: join(home, "constant.mode"), FAKE_CLAUDE_RATE_LIMIT_FILE: join(home, "constant.limit"), FAKE_CLAUDE_PROMPTS: join(home, "constant.prompts"),
        }, config: { cli: FAKE_CLAUDE } },
        // signed in until the test writes "out"
        backup: { driver: "claudeAgent", displayName: "Backup fixture", environment: { FAKE_CLAUDE_AUTH_FILE: join(home, "backup.auth") }, config: { cli: FAKE_CLAUDE } },
      };
    },
  });
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("the lead's backup list in action (P1-17)", () => {
  it("runs on the first backup that can when the constant is limited, and back on the constant after the reset; an empty list waits with one notice", async () => {
    const entries = (await h.pool()).entries;
    const modelOf = (instanceId: string) => entries.find((entry: any) => entry.instanceId === instanceId).model as string;
    const chief = await h.createBot("Chief", "gated", modelOf("gated"));
    expect((await h.api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true })).status).toBe(200);
    const constant = { instanceId: "constant", model: modelOf("constant") };
    const backups = [{ instanceId: "backup", model: modelOf("backup") }, { instanceId: "gated", model: modelOf("gated") }];
    const lead = await h.api("PATCH", "/api/routing/roles", { lead: { selection: constant, backups } });
    expect(lead.status, JSON.stringify(lead.body)).toBe(200);
    const send = (text: string) => h.api("POST", `/api/bots/${chief.id}/messages`, { text, threadId: chief.threadId });
    const idle = () => expect.poll(async () => Boolean((await h.botState(chief.id))?.busy), { timeout: 20_000 }).toBe(false);

    // The constant runs the lead's turn, and its account runs out until T.
    const resetsAt = Date.now() + 15_000;
    hitLimit(resetsAt);
    expect((await send("FIRST_TURN")).status).toBe(202);
    await expect.poll(() => limitedUntil(), { timeout: 20_000 }).toBe(Math.ceil(resetsAt / 1000) * 1000);
    expect(leadPrompts()).toContain("FIRST_TURN");
    await idle();

    // Backup 1 is not ready: the turn runs on backup 2. One row, one line.
    writeFileSync(file("backup.auth"), "out");
    await expect.poll(async () => (await h.api("GET", "/api/routing/engines")).body.engines.find((engine: any) => engine.instanceId === "backup")?.state, { timeout: 15_000 }).toBe("signed-out");
    expect((await send("SECOND_TURN")).status).toBe(202);
    await expect.poll(() => h.dumpOf(chief.threadId)?.argv, { timeout: 15_000 }).toBeTruthy();
    const argv = h.dumpOf(chief.threadId)!.argv!;
    expect(argv[argv.indexOf("--model") + 1]).toBe(backups[1]!.model);
    expect(leadRows()).toEqual([{ from: "constant", to: "gated", source: "recovery" }]);
    expect(await notices(chief.threadId)).toEqual([expect.stringContaining("The lead runs on backup 2")]);
    h.release(chief.threadId);
    await idle();
    // Only the turn moved: the bot's own model and the owner's list stay.
    expect((await h.botState(chief.id)).modelSelection).toMatchObject({ instanceId: "gated" });
    expect((await h.api("GET", "/api/routing/roles")).body.lead).toMatchObject({ selection: constant, backups });

    // The clock passes T: the next turn runs on the constant; one row back.
    writeFileSync(file("constant.mode"), "happy");
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, resetsAt - Date.now() + 1_000)));
    expect((await send("THIRD_TURN")).status).toBe(202);
    await expect.poll(() => leadPrompts().includes("THIRD_TURN"), { timeout: 20_000 }).toBe(true);
    expect(leadRows()).toEqual([{ from: "constant", to: "gated", source: "recovery" }, { from: "gated", to: "constant", source: "recovery" }]);
    expect((await notices(chief.threadId)).at(-1)).toContain("the lead is back on it");
    await idle();

    // An empty backup list: once the constant is limited, no turn starts and
    // the owner gets one notice with the reset time.
    expect((await h.api("PATCH", "/api/routing/roles", { lead: { selection: constant, backups: [] } })).status).toBe(200);
    const later = Date.now() + 3_600_000;
    hitLimit(later);
    expect((await send("FOURTH_TURN")).status).toBe(202);
    await expect.poll(() => limitedUntil(), { timeout: 20_000 }).toBe(Math.ceil(later / 1000) * 1000);
    await idle();
    const before = (await notices(chief.threadId)).length;
    const refused = await send("FIFTH_TURN");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("The lead waits until");
    expect(await send("SIXTH_TURN")).toMatchObject({ status: 409 });
    const waited = (await notices(chief.threadId)).slice(before);
    expect(waited).toEqual([expect.stringContaining(new Date(Math.ceil(later / 1000) * 1000).toISOString())]);
    expect(leadPrompts()).not.toContain("FIFTH_TURN");
    expect(leadRows()).toHaveLength(2);
  }, 120_000);
  it("a lead whose model choice cannot be read does not run on its bot's model: the turn fails in its conversation, and the owner sees the failure and its recovery", async () => {
    const entries = (await h.pool()).entries;
    const gated = { instanceId: "gated", model: entries.find((entry: any) => entry.instanceId === "gated").model as string };
    const backupModel = entries.find((entry: any) => entry.instanceId === "backup").model as string;
    // The lead's own bot model differs from the lead's selection, so a turn
    // on the bot's model would show in the engine's argv.
    writeFileSync(file("backup.auth"), "in");
    const chief = await h.createBot("Lead Two", "backup", backupModel);
    expect((await h.api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true })).status).toBe(200);
    expect((await h.api("PATCH", "/api/routing/roles", { lead: { selection: gated, backups: [] } })).status).toBe(200);
    const send = (text: string) => h.api("POST", `/api/bots/${chief.id}/messages`, { text, threadId: chief.threadId });

    const replies = async () => (await h.messages(chief.threadId)).filter((message) => message.role === "bot" && message.kind === "text").length;
    const repliesBefore = await replies();
    const db = new DatabaseSync(join(h.home, ".openmausbot", "hattera.db"), { timeout: 5_000 });
    try {
      db.exec("ALTER TABLE lead_selection RENAME TO lead_selection_hidden");
      const refused = await send("UNREADABLE_TURN");
      expect(refused.status).toBe(503);
      expect(JSON.stringify(refused.body)).toContain("Lead Two's turn did not run: Hattera could not choose the lead's model");
      const lines = (await h.messages(chief.threadId)).map((message) => String(message.tool?.name ?? ""));
      expect(lines.some((line) => line.includes("Lead Two's turn did not run: Hattera could not choose the lead's model") && line.includes("lead_selection"))).toBe(true);
      expect(h.dumpOf(chief.threadId)).toBeUndefined();
      // Nothing started on the bot's model either: no turn, no reply.
      expect(Boolean((await h.botState(chief.id))?.busy)).toBe(false);
      expect(await replies()).toBe(repliesBefore);
      const failing = (await h.api("GET", "/api/routing/health")).body;
      expect(failing).toMatchObject({ status: "failing", lastOperation: "lead-turn", lastKind: "must", failingOperations: expect.arrayContaining(["lead-turn"]) });
    } finally {
      db.exec("ALTER TABLE lead_selection_hidden RENAME TO lead_selection");
      db.close();
    }

    // Readable again: the lead's turn runs on the lead's selection.
    expect((await send("READABLE_TURN")).status).toBe(202);
    await expect.poll(() => h.dumpOf(chief.threadId)?.argv, { timeout: 15_000 }).toBeTruthy();
    const argv = h.dumpOf(chief.threadId)!.argv!;
    expect(argv[argv.indexOf("--model") + 1]).toBe(gated.model);
    h.release(chief.threadId);
    await expect.poll(async () => Boolean((await h.botState(chief.id))?.busy), { timeout: 20_000 }).toBe(false);
    expect((await h.api("GET", "/api/routing/health")).body).toMatchObject({ status: "recovered", failingOperations: [] });
  }, 120_000);
});
