import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from "../scripts/control-hattera.ts";
import { STATIC_CLAUDE_MODELS } from "./drivers/claude.ts";
import { MODEL_CHOICE_NEEDED } from "../shared/wire.ts";
import { waitForExit } from "./testing/cleanup.ts";

// P1-10: with several engines ready, no saved default and no pool (routing
// spine off), nothing may pick an engine by its name or its place in the
// list. A new bot is made in the choose-a-model state, and its turns say so
// with MODEL_CHOICE_NEEDED instead of naming an empty engine.
it("makes a new bot wait for a model choice when several engines are ready and none is chosen", async () => {
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    // A second ready engine, so the first is not the only one that can run.
    config.instances.second = { ...config.instances.claude, displayName: "Second fixture" };
    delete config.defaultModelSelection;
    writeFileSync(configPath, JSON.stringify(config));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try {
        const { status, body } = await api("GET", "/api/instances");
        return status === 200 && ["claude", "second"].every((id) =>
          (body.instances as any[]).some((instance) => instance.instanceId === id && instance.snapshot?.state === "available"));
      } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);

    const defaults = await api("GET", "/api/bot-defaults");
    expect(defaults.body.modelSelection).toEqual({ instanceId: "", model: "" });
    const created = await api("POST", "/api/bots", { name: "Undecided" });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const threadId: string = bot.threadId;
    expect(bot.modelSelection).toEqual({ instanceId: "", model: "" });

    const refused = await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello", threadId: threadId });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe(MODEL_CHOICE_NEEDED);
    expect(refused.body.error).toContain("Undecided has no model yet");
    expect(refused.body.error).not.toContain("provider instance");

    // The owner chooses; the same bot then runs.
    const chosen = { instanceId: "second", model: STATIC_CLAUDE_MODELS.default };
    const patched = await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { modelSelection: chosen, updateBotDefault: true });
    expect(patched.status).toBe(200);
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello", threadId: threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    const settled = await runControlOmb(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30", "--url", url]) as any;
    expect(settled.status).toBe("settled");
  } finally {
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 90_000);
