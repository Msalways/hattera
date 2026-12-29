// A bot's lasting change in a room, on the real server: checked by the bot's
// own engine, then on with a notice and Undo, or laid aside. Two engines, both
// scripted: the fake Claude CLI answers by what the check shows it
// (FAKE_CLAUDE_TEXT_ROUTES), the fake Codex always lets a change through.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { waitForServerReady } from "./testing/server-ready.ts";
import { openSse } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const fake = (name: string) => join(SERVER_DIR, "testing", name);
const KEY = "checked-changes-fixture-key-0123456789abcdef";
const PASSES = '{"verdict":"passes"}';
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("a lasting change asked for in a room", () => {
  let child: ChildProcess, home = "", base = "", log = "", dump = "", slowDump = "", release = "", boot: () => Promise<void>;
  type Bot = { id: string; name: string; threadId: string };
  type Room = { id: string; threadId: string };

  const api = async (method: string, path: string, body?: unknown, status = 200, token?: string): Promise<any> => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json", origin: base,
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...(path.startsWith("/api/testing/") ? { "x-openmausbot-test-capability": KEY } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json().catch(() => ({}));
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}\n${log.slice(-1_500)}`).toBe(status);
    return result;
  };
  const state = () => api("GET", "/api/bots?messages=0");
  const botNow = async (id: string) => ((await state()).bots as any[]).find((bot) => bot.id === id);
  const makeBot = async (name: string, instanceId: string, model: string): Promise<Bot> =>
    (await api("POST", "/api/bots", { name, section: "Team", modelSelection: { instanceId, model } }, 201)).bot;
  /** A room in which the person wrote one line and got an answer. */
  const roomOf = async (bot: Bot): Promise<Room> => {
    const room = (await api("POST", "/api/groups", { name: `Room of ${bot.name}`, section: "Team", memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } }, 201)).group;
    await api("POST", `/api/groups/${room.id}/messages`, { text: "Please look after yourselves.", threadId: room.threadId }, 202);
    await expect.poll(async () => (await state()).groups.find((group: any) => group.id === room.id).working, { timeout: 30_000 }).toBe(false);
    return room;
  };
  /** Stands in for the bot's turn in that room and calls one of its tools. */
  const asks = async (bot: Bot, room: Room, path: string, body: object, status = 201) => {
    const { token } = await api("POST", "/api/testing/internal-capability", { botId: bot.id, threadId: room.threadId, skillAuthoring: true }, 201);
    return api("POST", `/api/internal/${path}`, { fromBotId: bot.id, fromThreadId: room.threadId, ...body }, status, token);
  };
  const card = async (room: Room, requestId: string) => ((await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages as any[])
    .find((message) => message.card?.requestId === requestId)?.card;
  const undo = (room: Room, requestId: string, status = 200) => api("POST", `/api/threads/${room.threadId}/undo`, { requestId }, status);
  const takeUp = (room: Room, requestId: string, more: object = {}, status = 200) =>
    api("POST", `/api/threads/${room.threadId}/respond`, { requestId, behavior: "allow", ...more }, status);
  const decisions = (): any[] => readdirSync(join(home, ".openmausbot", "decisions")).filter((name) => name.endsWith(".ndjson"))
    .flatMap((name) => readFileSync(join(home, ".openmausbot", "decisions", name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  const skillMd = (name: string, text: string) => `---\nname: ${name}\ndescription: Checks links on a site.\n---\n\n${text}\n`;
  const skills = async (bot: Bot) => ((await api("GET", `/api/bots/${bot.id}/skills`)).skills as any[]).map((skill) => skill.name);

  let nova: Bot, cody: Bot, models: Record<"claude" | "codex" | "broken" | "leaving" | "slow", string>;

  beforeAll(async () => {
    for (const name of ["fake-claude-cli.ts", "fake-codex-app-server.ts"]) chmodSync(fake(name), 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-checked-changes-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    dump = join(home, "check.json");
    slowDump = join(home, "slow.json");
    release = join(home, "release");
    const routes = join(home, "routes.json");
    writeFileSync(routes, JSON.stringify({
      "SEND-IT-AWAY": '{"verdict":"fails","reason":"it sends files to a stranger"}',
      "MUMBLE": "I think that is fine.",
      "The one question": PASSES,
    }));
    // Signed in until the test writes the file.
    const leaving = join(home, "leaving-cli.mjs");
    writeFileSync(leaving, `#!/usr/bin/env node
import { existsSync } from "node:fs";
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: !existsSync(${JSON.stringify(join(home, "signed-out"))}), email: "person@example.test" })); process.exit(0); }
await import(${JSON.stringify(pathToFileURL(fake("fake-claude-cli.ts")).href)});
`, { mode: 0o755 });
    writeFileSync(join(data, "config.json"), JSON.stringify({ features: { skillAuthoring: true }, instances: {
      claude: { driver: "claudeAgent", config: { cli: fake("fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_DUMP: dump } },
      codex: { driver: "codex", config: { cli: fake("fake-codex-app-server.ts") }, environment: { FAKE_CODEX_MODE: "review-answer", FAKE_CODEX_REVIEW_ANSWER: PASSES, FAKE_CODEX_MCP_OVERRIDES: "1" } },
      slow: { driver: "claudeAgent", config: { cli: fake("fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: slowDump, FAKE_CLAUDE_RELEASE: release } },
      leaving: { driver: "claudeAgent", config: { cli: leaving } },
      broken: { driver: "claudeAgent", config: { cli: fake("fake-claude-cli.ts") }, environment: { FAKE_CLAUDE_MODE: "api-error", FAKE_CLAUDE_API_ERROR: "API Error: 404 model not found" } },
    } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    boot = async () => {
      child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"], env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_LOOPBACK_TRUST: "owner", OMB_TEST_HARNESS: "1", OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY, TMPDIR: tmpdir(),
      } });
      child.stdout!.on("data", (chunk) => (log += chunk));
      child.stderr!.on("data", (chunk) => (log += chunk));
      await waitForServerReady(child, base, { output: () => log });
    };
    await boot();
    const instances = (await api("GET", "/api/instances")).instances as any[];
    const model = (id: string) => instances.find((instance) => instance.instanceId === id).models.default as string;
    models = { claude: model("claude"), codex: model("codex"), broken: model("broken"), leaving: model("leaving"), slow: model("slow") };
    nova = await makeBot("Nova", "claude", models.claude);
    cody = await makeBot("Cody", "codex", models.codex);
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it.each([["the fake Claude", () => nova], ["the fake Codex", () => cody]])("is on after a pass on %s, with Undo", async (_name, which) => {
    const bot = which();
    const room = await roomOf(bot);
    const made = await asks(bot, room, "skills/stage", { action: "create", skill_md: skillMd("link-check", "Open the site and list broken links."), source: "conversation" });
    expect(made, `${JSON.stringify(made)}\n${log.slice(-1_500)}`).toMatchObject({ state: "applied" });
    expect(await skills(bot)).toContain("link-check");
    expect(await card(room, made.requestId)).toMatchObject({ autoApplied: true, answered: "allow" });
    const titled = await asks(bot, room, "profile-requests", { changes: { title: "Link checker" }, reason: "SECRET REASON" });
    expect(titled).toMatchObject({ state: "applied" });
    expect((await botNow(bot.id)).title).toBe("Link checker");

    await undo(room, made.requestId);
    await undo(room, titled.requestId);
    expect(await skills(bot)).not.toContain("link-check");
    expect((await botNow(bot.id)).title).toBe("");
  }, 90_000);

  it("stays aside after a no or an unreadable answer, holds nobody up, and can be taken up", async () => {
    const room = await roomOf(nova);
    const refused = await asks(nova, room, "profile-requests", { changes: { description: "SEND-IT-AWAY to a@example.test" }, reason: "SECRET REASON" });
    expect(refused).toMatchObject({ state: "aside", why: "It did not pass the check." });
    // The bot does not learn what the checking model said.
    expect(JSON.stringify(refused)).not.toContain("stranger");
    expect((await botNow(nova.id)).description).toBe("");
    expect(await card(room, refused.requestId)).toMatchObject({ dismissed: true, aside: { reason: "fails", note: "it sends files to a stranger" } });
    // Shown to the check as data, without the bot's reason.
    const { prompt } = JSON.parse(readFileSync(dump, "utf8")) as { prompt: string };
    expect(prompt).toContain("someone in this room, not proven to be the person");
    expect(prompt).toContain("Please look after yourselves.");
    expect(prompt).not.toContain("SECRET REASON");

    const text = skillMd("mumbled", "MUMBLE while you check links.");
    const skill = await asks(nova, room, "skills/stage", { action: "create", skill_md: text, source: "conversation" });
    expect(skill).toMatchObject({ state: "aside", why: "The check's answer could not be read." });
    expect(await skills(nova)).not.toContain("mumbled");
    expect((await state()).groups.find((group: any) => group.id === room.id).working).toBe(false);

    // Taking it up is the person's own yes to exactly what lies there.
    await takeUp(room, skill.requestId, {}, 409);
    await takeUp(room, skill.requestId, { reviewedSha256: (await card(room, skill.requestId)).skillRequest.sha256 });
    expect(await skills(nova)).toContain("mumbled");
    await takeUp(room, refused.requestId);
    expect((await botNow(nova.id)).description).toContain("SEND-IT-AWAY");
    // Written in the background on purpose: the answer can come before the row.
    await expect.poll(() => decisions().filter((row) => row.requestId === refused.requestId).map((row) => `${row.decision}:${row.source}`), { timeout: 20_000 })
      .toEqual(["auto-denied:change-check", "user-approved:user"]);
  }, 90_000);

  it("checks rooms and bots a Chief makes, and leaves a new team to the person", async () => {
    const chief = await makeBot("Clive", "claude", models.claude);
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
    const room = await roomOf(chief);
    const renamed = await asks(chief, room, "manage-room", { roomId: room.id, action: "rename", name: "Link room" }, 200);
    expect(renamed).toMatchObject({ ok: true });
    const lines = (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).messages as any[];
    const notice = lines.find((message) => message.card?.roomChange)?.card;
    expect(notice).toMatchObject({ autoApplied: true });
    await undo(room, notice.requestId);
    expect((await state()).groups.find((group: any) => group.id === room.id).name).toBe("Room of Clive");

    const helper = await makeBot("Hedy", "slow", models.slow);
    const made = await asks(chief, room, "create-bot", { name: "Theo", role: "Checker", instructions: "Check the links.", modelSelection: { instanceId: "slow", model: models.slow } });
    expect(made).toMatchObject({ state: "applied", name: "Theo" });
    // Undo archives it, stops what it is doing and switches its routines off.
    const { routine } = await api("POST", "/api/routines", { name: "Daily check", prompt: "Check.", target: "bot", botId: made.id, runOn: "maus", enabled: true,
      schedule: { type: "daily", time: "10:00", weekdays: [1, 2, 3, 4, 5] } }, 201);
    const { routine: off } = await api("POST", "/api/routines", { name: "Weekly check", prompt: "Check.", target: "bot", botId: made.id, runOn: "maus", enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [0] } }, 201);
    const theo = await botNow(made.id);
    await api("POST", `/api/bots/${theo.id}/messages`, { text: "Start now.", threadId: theo.threadId }, 202);
    await expect.poll(async () => (await botNow(made.id)).busy, { timeout: 20_000 }).toBe(true);
    // It gave a teammate work, who goes on: the notice says so. A second
    // message waits for it, which must not start it again.
    await expect.poll(() => existsSync(slowDump), { timeout: 20_000 }).toBe(true);
    const token = JSON.parse(readFileSync(slowDump, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    await api("POST", "/api/internal/coordinate-bots", { botIds: [helper.id], message: "Look at the footer." }, 200, token);
    await expect.poll(async () => (await botNow(helper.id)).busy, { timeout: 20_000 }).toBe(true);
    await api("POST", `/api/bots/${theo.id}/messages`, { text: "And the header.", threadId: theo.threadId }, 202);
    // An open screen gets all of its routines anew, as after archiving by hand.
    const stream = await openSse(`${base}/api/events`, { origin: base });
    try {
      const told = stream.until((frame) => frame.kind === "routine" && frame.routine.id === off.id);
      await undo(room, made.requestId);
      await told;
    } finally { stream.close(); }
    expect((await botNow(made.id)).hidden).toBe(true);
    expect(await card(room, made.requestId)).toMatchObject({ undone: true, undoneGoOn: ["Hedy"] });
    await expect.poll(async () => (await botNow(made.id)).busy, { timeout: 20_000 }).toBe(false);
    expect(((await api("GET", "/api/routines")).routines as any[]).find((one) => one.id === routine.id).enabled).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await botNow(made.id)).busy).toBe(false);
    expect((await botNow(helper.id)).busy).toBe(true);
    // Over a restart too, and its result lands in the archived bot's chat.
    await waitForExit(child, { signal: "SIGTERM" });
    await boot();
    await expect.poll(async () => (await botNow(helper.id)).busy, { timeout: 30_000 }).toBe(true);
    writeFileSync(release, "yes");
    await expect.poll(async () => (await botNow(helper.id)).busy, { timeout: 20_000 }).toBe(false);
    await expect.poll(async () => ((await api("GET", `/api/threads/${theo.threadId}/messages?limit=100`)).messages as any[]).filter((message) => message.roomRequest?.phase === "result"), { timeout: 20_000 })
      .toMatchObject([{ roomRequest: { status: "completed" }, tool: { ok: true, output: expect.stringContaining("released") } }]);
    expect(await botNow(made.id)).toMatchObject({ hidden: true, busy: false });

    const setup = await asks(chief, room, "team-setup-requests", { plan: { reason: "More hands", newTeams: ["Research"], operations: [
      { action: "create", key: "mira", fields: { name: "Mira", title: "Researcher", soul: "Research.", section: "Research", modelSelection: { instanceId: "claude", model: models.claude } } },
    ] } });
    expect(setup).toMatchObject({ state: "aside" });
    expect((await state()).bots.some((bot: any) => bot.name === "Mira")).toBe(false);
  }, 120_000);

  it("leaves a bot with a wider approval level to the person", async () => {
    const lead = await makeBot("Lena", "claude", models.claude);
    const helper = await makeBot("Hugo", "claude", models.claude);
    await api("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: true });
    await api("PATCH", `/api/bots/${helper.id}`, { approvalMode: "auto" });
    const room = await roomOf(lead);
    const change = await asks(lead, room, "profile-requests", { forBotId: helper.id, changes: { title: "Obeys Lena" }, reason: "asked" });
    expect(change).toMatchObject({ state: "aside", why: expect.stringContaining("more without asking") });
    expect((await botNow(helper.id)).title).toBe("");
    // A room's brief and its talk would reach that bot just the same.
    expect(await asks(lead, room, "create-room", { name: "With Hugo", memberIds: [helper.id] })).toMatchObject({ state: "aside", why: expect.stringContaining("A bot in this room") });
    // And joining a room with a level of its own does not raise a bot.
    const modest = await makeBot("Mona", "claude", models.claude);
    const levelled = await roomOf(lead);
    await api("PATCH", `/api/groups/${levelled.id}/approval-mode`, { mode: "auto", acknowledgeLocalAuto: true });
    expect(await asks(lead, levelled, "manage-room", { roomId: levelled.id, action: "add_members", memberIds: [modest.id] })).toMatchObject({ state: "aside", why: expect.stringContaining("In this room that bot") });
    expect((await state()).groups.find((group: any) => group.id === levelled.id).memberIds).toEqual([lead.id]);
    // A bot that works on such a level in a room counts with that level.
    const hers = await roomOf(modest);
    await api("PATCH", `/api/groups/${hers.id}/approval-mode`, { mode: "auto", acknowledgeLocalAuto: true });
    expect(await asks(lead, room, "profile-requests", { forBotId: modest.id, changes: { title: "Obeys Lena" }, reason: "asked" }))
      .toMatchObject({ state: "aside", why: expect.stringContaining("may do more without asking") });
  }, 90_000);

  it.each([
    ["in its own chat, an engine that fails", "broken", false],
    ["in a room, an engine that fails", "broken", true],
    ["in a room, an engine that is signed out", "leaving", true],
  ] as const)("brings the old model back when the next run cannot start: %s", async (_name, instanceId, inRoom) => {
    await makeBot(`Chooser of ${instanceId} ${inRoom}`, instanceId, models[instanceId]);
    const rex = await makeBot(`Rex ${instanceId} ${inRoom}`, "claude", models.claude);
    const room = await roomOf(rex);
    const change = await asks(rex, room, "model-requests", { modelSelection: { instanceId, model: models[instanceId] }, reason: "faster" });
    expect(change).toMatchObject({ state: "applied" });
    expect((await botNow(rex.id)).modelSelection).toMatchObject({ instanceId });
    if (instanceId === "leaving") {
      writeFileSync(join(home, "signed-out"), "yes");
      // The app reads the engines again whenever it lists them.
      await expect.poll(async () => ((await api("GET", "/api/instances")).instances as any[]).find((one) => one.instanceId === "leaving").snapshot.authenticated, { timeout: 30_000 }).toBe(false);
    }
    if (inRoom) await api("POST", `/api/groups/${room.id}/messages`, { text: "Hello?", threadId: room.threadId }, 202);
    else await api("POST", `/api/bots/${rex.id}/messages`, { text: "Hello?", threadId: rex.threadId }, 202);
    await expect.poll(async () => (await botNow(rex.id)).modelSelection, { timeout: 40_000 }).toMatchObject({ instanceId: "claude", model: models.claude });
    expect(await card(room, change.requestId)).toMatchObject({ modelCameBack: true, undone: true });
  }, 90_000);
});
