// Archiving a bot on the real server: what it had on goes off and is named,
// stays off after restoring and a restart, and goes on again by one button.
// A bot archived earlier, with something still on, is shown in Needs you. A
// bot with a daily code review, and one with a weekly family reminder. No
// model answers here: nothing is due.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { waitForServerReady } from "./testing/server-ready.ts";
import { openSse } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));

describe.skipIf(process.platform === "win32")("archiving a bot", () => {
  let child: ChildProcess, home = "", base = "", log = "", port = 0;
  const api = async (method: string, path: string, body?: unknown, status = 200): Promise<any> => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json", origin: base }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json().catch(() => ({}));
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}\n${log.slice(-1_500)}`).toBe(status);
    return result;
  };
  const start = async () => {
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"], env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
      OMB_LOOPBACK_TRUST: "owner", OMB_TEST_HARNESS: "1", TMPDIR: tmpdir(),
    } });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    await waitForServerReady(child, base, { output: () => log });
  };
  const stop = () => waitForExit(child, { signal: "SIGTERM" });
  const bot = async (name: string): Promise<string> => (await api("POST", "/api/bots", { name, section: "Home" }, 201)).bot.id;
  const routine = async (name: string, botId: string, weekdays: number[], enabled = true): Promise<string> =>
    (await api("POST", "/api/routines", { name, prompt: `Do: ${name}`, botId, schedule: { type: "daily", time: "08:00", weekdays }, enabled }, 201)).routine.id;
  const webhook = async (name: string, botId: string): Promise<string> =>
    (await api("POST", "/api/webhooks", { name, prompt: `Do: ${name}`, botId, runOn: "maus", enabled: true }, 201)).webhook.id;
  const one = async (id: string) => [...(await api("GET", "/api/routines")).routines, ...(await api("GET", "/api/webhooks")).webhooks].find((each: any) => each.id === id);
  const shown = async () => ((await api("GET", "/api/needs-you")).items as any[]).filter((item) => item.kind === "archived_still_on");

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-archive-bot-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "config.json"), "{}");
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    await start();
  }, 120_000);
  afterAll(async () => { await stop(); await removeTempDir(home); });

  it("switches off what it had on, and one button switches on again just that", async () => {
    const mira = await bot("Mira"), juno = await bot("Juno");
    const review = await routine("Daily code review", mira, [1, 2, 3, 4, 5]), old = await routine("Old report", mira, [1], false), pushed = await webhook("New pull request", mira);
    const family = await routine("Family reminder", juno, [0]);
    expect((await api("PATCH", `/api/bots/${mira}`, { hidden: 1 }, 400)).error).toBe("hidden must be true or false");
    expect(await api("PATCH", `/api/bots/${mira}`, { hidden: true })).toMatchObject({ bot: { hidden: true }, switchedOff: ["Daily code review", "New pull request"] });
    for (const id of [review, pushed]) expect(await one(id)).toMatchObject({ enabled: false, offByArchive: true });
    expect(await one(old)).not.toHaveProperty("offByArchive");
    expect(await one(family)).toMatchObject({ enabled: true });
    expect(await api("PATCH", `/api/routines/${review}`, { enabled: true, again: true }, 409)).toMatchObject({ error: "This bot is archived. Restore it first." });
    // A change to an archived bot archives nothing again.
    expect(await api("PATCH", `/api/bots/${mira}`, { hidden: true })).not.toHaveProperty("switchedOff");
    await stop();
    await start();
    expect(await api("PATCH", `/api/bots/${mira}`, { hidden: false })).not.toHaveProperty("switchedOff");
    for (const id of [review, pushed]) expect(await one(id)).toMatchObject({ enabled: false, offByArchive: true });
    await api("PATCH", `/api/routines/${review}`, { enabled: true, again: true });
    await api("PATCH", `/api/webhooks/${pushed}`, { enabled: true, again: true });
    for (const id of [review, pushed]) { expect(await one(id)).toMatchObject({ enabled: true }); expect(await one(id)).not.toHaveProperty("offByArchive"); }
    expect(await one(old)).toMatchObject({ enabled: false });
    expect(await shown()).toEqual([]);
    // An open screen gets the routines of a bot that is restored, also when
    // it is restored by being made Chief.
    for (const back of [{ hidden: false }, { chiefOfStaff: true }]) {
      await api("PATCH", `/api/bots/${juno}`, { hidden: true });
      const stream = await openSse(`${base}/api/events`, { origin: base });
      try {
        const told = stream.until((frame) => frame.kind === "routine" && frame.routine.id === family);
        expect(await api("PATCH", `/api/bots/${juno}`, back)).toMatchObject({ bot: { hidden: false } });
        await told;
      } finally { stream.close(); }
    }
  }, 120_000);

  it("shows a bot archived earlier with something still on, changes nothing by itself, and switches it off by one button", async () => {
    const rosa = await bot("Rosa"), birthday = await routine("Birthday reminder", rosa, [0]), mail = await webhook("School mail", rosa);
    await stop();
    // As an earlier Hattera left it: archived, and still on.
    const file = join(home, ".openmausbot", "bots.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    (Array.isArray(saved) ? saved : saved.bots).find((each: any) => each.id === rosa).hidden = true;
    writeFileSync(file, JSON.stringify(saved));
    await start();
    await expect.poll(shown).toMatchObject([{ blocking: false, archived: { bots: [{ name: "Rosa", on: ["Birthday reminder", "School mail"] }] } }]);
    for (const id of [birthday, mail]) expect(await one(id)).toMatchObject({ enabled: true });
    await api("POST", "/api/routines/switch-off-archived", {});
    for (const id of [birthday, mail]) expect(await one(id)).toMatchObject({ enabled: false, offByArchive: true });
    await expect.poll(shown).toEqual([]);
  }, 120_000);
});
