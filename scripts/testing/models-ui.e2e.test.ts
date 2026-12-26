// Settings, Model routing, Models, in the real renderer against the isolated
// fixture with three fake providers: say yes to an account that may cost
// money, put two providers' models in one level, change their order with the
// keyboard, and read each step back from the server.
//
// Needs the pinned agent-browser binary, like control-hattera-ui.e2e.test.ts:
// CI's renderer smoke runs it (OMB_UI_E2E=1) and uploads the screenshots.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { LEVELS, type PoolKey, type PoolResponse } from "../../shared/routing.ts";
import { runControlOmb } from "../control-hattera.ts";
import { UI_TOOLS_DIR } from "./control-hattera-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const enabled = process.env.OMB_UI_E2E === "1" || Boolean(resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env }));
if (!enabled) console.log("skipping the Models screen e2e: set OMB_UI_E2E=1 to install the pinned browser");
const evidenceDir = resolve(ROOT, process.env.OMB_UI_EVIDENCE_DIR ?? ".omb-scratch/verify-evidence");
const rowKey = (key: PoolKey) => `${key.instanceId}/${key.model}/${key.variant}`;

describe("the Models screen in the real renderer", () => {
  let child: ChildProcess | undefined;
  afterAll(async () => { await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 }); });

  (enabled ? it : it.skip)("says yes to an account that may cost money and orders two providers' models in one level", async () => {
    let stdout = "", stderr = "";
    let info!: { ui: string; url: string };
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-hattera.ts"), "ui", "launch", "--routing-spine", "--engines", "codex,opencode"], {
      cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    child.on("error", (error) => { stderr += error.message; });
    await expect.poll(() => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`UI launcher exited: ${stderr}`);
      try { info = JSON.parse(stdout); return Boolean(info.ui); } catch { return false; }
    }, { timeout: 600_000, interval: 250 }).toBe(true);
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const snapshot = async () => (await ui("snapshot")).snapshot as string;
    const pool = async () => await fetch(`${info.url}/api/routing/pool`).then((response) => response.json()) as PoolResponse;
    /** Click what a selector finds, once it is there and can be clicked. */
    const clickOn = (selector: string) => expect.poll(() => evaluate(`(() => { const item = document.querySelector(${JSON.stringify(selector)}); if (!item || item.disabled) return false; item.click(); return true; })()`), { timeout: 15_000 }).toBe(true);
    const row = (key: PoolKey) => `[data-model-row=${JSON.stringify(rowKey(key))}]`;

    await expect.poll(snapshot, { timeout: 15_000 }).toContain('button "You"');
    await ui("click", "--name", "You");
    await ui("click", "--name", "Settings");
    await expect.poll(snapshot, { timeout: 15_000 }).toContain('button "Model routing"');
    await ui("click", "--name", "Model routing");
    await expect.poll(() => evaluate("document.querySelector('[data-models-chats]')?.textContent ?? ''"), { timeout: 30_000 }).toContain("Chats start on");
    mkdirSync(evidenceDir, { recursive: true });
    await ui("screenshot", "--out", join(evidenceDir, "models-screen-draft.png"));

    // Nobody set anything up: it is Hattera's draft, and nothing blocks it.
    const before = await pool();
    expect(before.groupsBy).toBe("hattera");
    expect(await evaluate("document.querySelector('[data-models-by]').getAttribute('data-models-by')")).toBe("hattera");

    const asked = before.accounts.find((account) => account.needsYes);
    expect(asked, "the fixture has an account whose billing needs a yes").toBeDefined();
    await clickOn(`[data-account-question=${JSON.stringify(asked!.instanceId)}] button:last-of-type`);
    await expect.poll(async () => (await pool()).accounts.find((account) => account.instanceId === asked!.instanceId)?.yesAt ?? null, { timeout: 15_000 }).not.toBeNull();
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-account-allowed=${JSON.stringify(asked!.instanceId)}]'))`), { timeout: 10_000 }).toBe(true);

    // Two models of two providers go to Very easy, one after the other.
    const drafted = await pool();
    const there = new Set((drafted.draft?.groups.very_easy ?? []).map(rowKey));
    // Rows of their own: an older version moves with the newer one it stands behind.
    const newer = new Set(drafted.entries.flatMap((entry) => (entry.olderThan ? [rowKey(entry.olderThan)] : [])));
    const usable = drafted.entries.filter((entry) => entry.usable && !entry.olderThan && !newer.has(rowKey(entry)) && !there.has(rowKey(entry)));
    const first = usable[0]!;
    const second = usable.find((entry) => entry.instanceId !== first.instanceId)!;
    expect(second, "the fixture has models of two providers").toBeDefined();
    const putInVeryEasy = async (key: PoolKey) => {
      // Open whatever is folded, so the row is on the page wherever it stands.
      await evaluate("document.querySelectorAll('[data-models-section] > button[aria-expanded=false], [data-group-more]').forEach((item) => item.click()); true");
      await clickOn(`${row(key)} [data-control=menu] button`);
      await clickOn('[role=menu] [data-menu-key="to-very_easy"]');
      await expect.poll(async () => (await pool()).groups.very_easy.map(rowKey), { timeout: 15_000 }).toContain(rowKey(key));
    };
    await putInVeryEasy(first);
    // The first change made the setup the owner's.
    expect((await pool()).groupsBy).toBe("owner");
    await putInVeryEasy(second);
    const placed = async () => (await pool()).groups.very_easy.map(rowKey).slice(-2);
    expect(await placed()).toEqual([rowKey(first), rowKey(second)]);

    // The keyboard changes their order and stays on the row it moved.
    await evaluate(`document.querySelector(${JSON.stringify(`${row(second)} [data-control=handle]`)}).focus(); true`);
    await ui("press", "--keys", "ArrowUp");
    await expect.poll(placed, { timeout: 15_000 }).toEqual([rowKey(second), rowKey(first)]);
    expect(await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(`${row(second)} [data-control=handle]`)})`)).toBe(true);
    expect(await evaluate("document.querySelector('[data-models-said]').textContent")).toContain("in Very easy");
    // Every level is on the page, the empty ones as one line.
    expect(await evaluate("[...document.querySelectorAll('[data-model-group]')].map((item) => item.dataset.modelGroup).join()")).toBe(LEVELS.join());

    // Start again from Hattera's draft: it says first what would change.
    await clickOn("[data-models-again] button");
    await expect.poll(() => evaluate("document.querySelectorAll('[data-models-again-changes] li').length"), { timeout: 15_000 }).toBeGreaterThan(0);
    await ui("screenshot", "--out", join(evidenceDir, "models-screen-again.png"));
    expect(await placed()).toEqual([rowKey(second), rowKey(first)]);
    await ui("click", "--name", "Start again");
    await expect.poll(async () => (await pool()).groups.very_easy.map(rowKey), { timeout: 15_000 }).not.toContain(rowKey(first));
    await evaluate("document.querySelector('[data-models]').scrollIntoView(); true");
    await ui("screenshot", "--out", join(evidenceDir, "models-screen.png"));
    await evaluate("document.documentElement.dataset.skin = 'foundry'; true");
    await ui("screenshot", "--out", join(evidenceDir, "models-screen-dark.png"));
  }, 900_000);
});
