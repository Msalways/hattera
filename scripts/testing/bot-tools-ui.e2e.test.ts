// Full-app regression through the existing disposable browser harness. No
// real provider, OAuth account, MCP package, or user data is used.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { BOT_ROLES, roleProfilePatch } from "../../src/lib/bot-roles.ts";
import { runControlOmb } from "../control-hattera.ts";
import { UI_TOOLS_DIR } from "./control-hattera-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const binary = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(binary);
if (!enabled) console.log("skipping bot tools UI e2e: no agent-browser; set OMB_UI_E2E=1 to install the pinned release");
const LAUNCH_TIMEOUT_MS = forced && !binary ? 600_000 : 180_000;

interface FixtureInfo { ui: string; url: string; dataDir: string; logPath: string }
interface SavedBot { id: string; name: string; soul?: string; mcpServers?: string[]; computer?: string; browser?: boolean }

describe("bot setup and tools in the real renderer", () => {
  let child: ChildProcess | undefined;
  let info: FixtureInfo;
  afterAll(async () => {
    if (child?.connected) child.send("stop");
    await waitForExit(child, { graceMs: 30_000 });
  });

  (enabled ? it : it.skip)("creates roles, configures per-bot MCP access, and recovers a rejected preset", async () => {
    let stdout = "";
    let stderr = "";
    // Windows kill("SIGINT") terminates immediately instead of delivering a
    // catchable signal. Ask the disposable launcher to run its normal cleanup.
    const launcher = new URL("./control-hattera-ui.ts", import.meta.url).href;
    const bootstrap = `import { launchUi } from ${JSON.stringify(launcher)};
      process.on('message', message => { if (message === 'stop') process.emit('SIGINT'); });
      try { await launchUi([]); } finally { process.disconnect(); }`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", bootstrap], {
      cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    child.on("error", (error) => { stderr += error.message; });
    await expect.poll(() => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`UI launcher exited: ${stderr}`);
      try { info = JSON.parse(stdout); return Boolean(info.ui); } catch { return false; }
    }, { timeout: LAUNCH_TIMEOUT_MS + 120_000, interval: 250 }).toBe(true);
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const click = (name: string) => ui("click", "--name", name);
    const press = (keys: string) => ui("press", "--keys", keys);
    const bots = async (): Promise<SavedBot[]> => (await fetch(`${info.url}/api/bots`).then((response) => response.json())).bots;
    const snapshot = async () => (await ui("snapshot")).snapshot as string;
    const openTools = async () => {
      // Open the profile from the chat header. A remembered section can
      // already have the Access row expanded, so expand only when collapsed.
      const state = await ui("snapshot", "--interactive");
      const profile = Object.entries(state.refs as Record<string, { role: string; name: string }>)
        .find(([, entry]) => entry.role === "button" && /Open .+ profile/.test(entry.name));
      expect(profile).toBeDefined();
      await ui("click", "--ref", `@${profile![0]}`);
      const accessExpanded = () => evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === 'Access and permissions')?.getAttribute('aria-expanded')");
      await expect.poll(accessExpanded, { timeout: 10_000 }).toMatch(/^(?:true|false)$/);
      if ((await accessExpanded()) !== "true") await click("Access and permissions");
    };
    const chooseRole = async (roleId: string) => {
      await expect.poll(snapshot, { timeout: 10_000 }).toContain("Starting role");
      await evaluate(`(() => {
        const select = [...document.querySelectorAll('[role=dialog] select')].find(el => [...el.options].some(option => option.value === ${JSON.stringify(roleId)}));
        if (!select || select.disabled) throw new Error("Starting role is unavailable");
        select.value = ${JSON.stringify(roleId)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
    };
    const dialogCount = () => evaluate("document.querySelectorAll('[role=dialog]').length");
    const original = await bots();
    const coder = BOT_ROLES.find((role) => role.id === "coder")!;

    // Hold creation in this disposable browser to exercise a close/reopen
    // while the request is pending, not just two clicks in one dialog.
    await evaluate(`(() => {
      const fetch = window.fetch.bind(window);
      window.botCreateRequests = 0;
      window.fetch = (input, init) => {
        if (String(input) === '/api/bots' && init?.method === 'POST') {
          window.botCreateRequests++;
          return new Promise(resolve => {
            window.releaseBotCreation = () => { window.fetch = fetch; resolve(fetch(input, init)); };
          });
        }
        return fetch(input, init);
      };
      return true;
    })()`);
    await press("Control+Shift+n");
    await chooseRole(coder.id);
    expect(await evaluate("window.botCreateRequests")).toBe(0);
    await click("Create bot");
    await expect.poll(() => evaluate("window.botCreateRequests"), { timeout: 10_000 }).toBe(1);
    await press("Escape");
    expect(await dialogCount()).toBe(0);
    await press("Control+Shift+n");
    expect(await evaluate("document.querySelector('[role=dialog]')?.getAttribute('aria-busy')")).toBe("true");
    expect(await evaluate("[...document.querySelectorAll('[role=dialog] fieldset button, [role=dialog] input, [role=dialog] select, [role=dialog] textarea')].every(b => b.matches(':disabled'))")).toBe(true);
    await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.includes('Create bot')).click()");
    expect(await evaluate("window.botCreateRequests")).toBe(1);
    // Close remains usable; a slow server must not trap the user in a modal.
    await click("Close");
    expect(await dialogCount()).toBe(0);
    await press("Control+Shift+n");
    await evaluate("window.releaseBotCreation(); true");
    await expect.poll(async () => (await bots()).find((bot) => bot.name === coder.name)?.soul, { timeout: 10_000 }).toBe(coder.soul);
    const created = (await bots()).filter((bot) => !original.some((old) => old.id === bot.id));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject(roleProfilePatch(coder));
    expect(created[0].computer).toBe(original[0].computer);
    expect(created[0].browser).toBe(original[0].browser);
    await expect.poll(() => evaluate("document.querySelector('[role=dialog]')?.getAttribute('aria-busy')"), { timeout: 10_000 }).toBe("false");
    // The old dialog's callback must not close this newer dialog instance.
    expect(await dialogCount()).toBe(1);
    await press("Escape");
    await expect.poll(dialogCount, { timeout: 10_000 }).toBe(0);

    // Give the selected disposable bot real usage, for its line in settings
    // and the one Usage page that line leads to.
    await runControlOmb(["send", "--bot", created[0].id, "--text", "Reply briefly for the sidebar test.", "--url", info.url]);
    expect((await runControlOmb(["wait", "--bot", created[0].id, "--timeout", "20", "--url", info.url]) as { status: string }).status).toBe("settled");
    await openTools();
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("No MCP servers added yet.");
    const usageExpanded = () => evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === 'History and usage')?.getAttribute('aria-expanded')");
    const openUsageRow = async () => {
      await click("History and usage");
      await expect.poll(usageExpanded, { timeout: 10_000 }).toBe("true");
      await expect.poll(() => evaluate("document.querySelector('[data-bot-settings-block=usage] [data-bot-usage-line]')?.textContent"), { timeout: 10_000 })
        .toBe(`${created[0].name} so far: $0.01 over 1 reply.`);
    };
    await openUsageRow();
    await click("History and usage");
    expect(await usageExpanded()).toBe("false");
    await openUsageRow(); // same section, already mounted, after collapse
    const search = await ui("snapshot", "--interactive");
    const searchRef = Object.entries(search.refs as Record<string, { role: string; name: string }>)
      .find(([, entry]) => entry.role === "textbox" && entry.name === "Search settings");
    expect(searchRef).toBeDefined();
    await ui("type", "--ref", `@${searchRef![0]}`, "--text", "usage");
    expect(await evaluate("document.querySelector('[aria-label=\"Search settings\"]')?.value")).toBe("usage");
    await openUsageRow(); // choosing a found row ends the search
    expect(await evaluate("document.querySelector('[aria-label=\"Search settings\"]')?.value")).toBe("");
    // The bot's own line leads to the one page with every bot's figures.
    await click("Open Usage");
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("All bots");
    expect(await evaluate("Boolean(document.querySelector('[data-bot-settings-block]'))")).toBe(false);
    await press("Escape");
    await expect.poll(dialogCount, { timeout: 10_000 }).toBe(0);
    await openTools();
    await ui("screenshot", "--out", `${info.logPath}.settings.png`);
    await click("About");
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("Optional ways to customize this bot. You can start chatting now.");
    await click("Access and permissions");
    await click("Add an MCP server…");
    // The registry loads on mount; Paste config is disabled until it finishes.
    await expect.poll(() => evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Paste config')?.disabled"), { timeout: 10_000 }).toBe(false);
    await click("Paste config");
    await expect.poll(() => evaluate("Boolean(document.querySelector('textarea[aria-label=\"Paste config\"]'))"), { timeout: 10_000 }).toBe(true);
    const pasted = await ui("snapshot", "--interactive");
    const textarea = Object.entries(pasted.refs as Record<string, { role: string; name: string }>)
      .find(([, entry]) => entry.role === "textbox" && entry.name === "Paste config");
    expect(textarea).toBeDefined();
    await ui("type", "--ref", `@${textarea![0]}`, "--text", JSON.stringify({ mcpServers: {
      fixture: { command: process.execPath, args: ["-e", "process.exit(0)"] },
    } }));
    await click("Add servers");
    const registry = async () => (await fetch(`${info.url}/api/mcp/servers`).then((response) => response.json())).servers;
    await expect.poll(registry, { timeout: 10_000 }).toMatchObject([{ name: "fixture", enabled: false }]);
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("Turn fixture on");
    await click("Turn fixture on");
    await expect.poll(registry, { timeout: 10_000 }).toMatchObject([{ name: "fixture", enabled: true }]);
    await press("Escape");
    await openTools();
    await expect.poll(() => evaluate("document.querySelector('[aria-label=\"Let this bot use fixture\"]')?.getAttribute('aria-checked')"), { timeout: 10_000 }).toBe("true");
    // Every bot has it from the start; one bot can be left out and taken in again.
    const granted = async () => (await bots()).find((bot) => bot.id === created[0].id)?.mcpServers ?? [];
    expect(await granted()).toEqual(["fixture"]);
    await click("Let this bot use fixture");
    await expect.poll(granted, { timeout: 10_000 }).toEqual([]);
    await expect.poll(() => evaluate("document.querySelector('[aria-label=\"Let this bot use fixture\"]')?.getAttribute('aria-checked')"), { timeout: 10_000 }).toBe("false");
    await click("Let this bot use fixture");
    await expect.poll(granted, { timeout: 10_000 }).toEqual(["fixture"]);
    await press("Escape");
    await openTools();
    await expect.poll(() => evaluate("document.querySelector('[aria-label=\"Let this bot use fixture\"]')?.getAttribute('aria-checked')"), { timeout: 10_000 }).toBe("true");

    // Opening New Bot above settings must replace the old modal, not leave
    // two focus traps competing. Escape closes only the one remaining layer.
    await press("Control+Shift+n");
    expect(await dialogCount()).toBe(1);
    await press("Shift+Tab");
    expect(await evaluate("document.querySelector('[role=dialog]')?.contains(document.activeElement)")).toBe(true);
    await press("Tab");
    expect(await evaluate("document.querySelector('[role=dialog]')?.contains(document.activeElement)")).toBe(true);
    await press("Escape");
    expect(await dialogCount()).toBe(0);

    // A failed profile step must roll back the incomplete bot and leave the
    // editable draft available for a single successful retry.
    const beforeFailure = await bots();
    await evaluate(`(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const path = input instanceof Request ? input.url : String(input);
        if (init?.method === 'PATCH' && /\\/api\\/bots\\/[^/]+$/.test(path) && typeof init.body === 'string' && JSON.parse(init.body).soul) {
          window.fetch = fetch;
          return Promise.resolve(new Response(JSON.stringify({error:'Fixture preset rejected'}), {status:409, headers:{'content-type':'application/json'}}));
        }
        return fetch(input, init);
      };
      return true;
    })()`);
    const ops = BOT_ROLES.find((role) => role.id === "ops")!;
    await press("Control+Shift+n");
    await chooseRole(ops.id);
    await click("Create bot");
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("Fixture preset rejected");
    expect((await bots()).map(bot => bot.id)).toEqual(beforeFailure.map(bot => bot.id));
    expect(await dialogCount()).toBe(1);
    await click("Create bot");
    await expect.poll(async () => (await bots()).length, { timeout: 10_000 }).toBe(beforeFailure.length + 1);
    await expect.poll(dialogCount, { timeout: 10_000 }).toBe(0);
    expect((await bots()).filter(bot => !beforeFailure.some(old => old.id === bot.id))).toMatchObject([{ name: ops.name, soul: ops.soul }]);

    // A link from outside the panel: the team map's Edit opens a bot's
    // Identity, further down the About page.
    if (!(await evaluate("Boolean(document.querySelector('[data-sidebar-nav=team-map]'))"))) await click("Tools");
    await click("Team map");
    const editFromMap = async () => {
      const edit = `document.querySelector('button[aria-label=${JSON.stringify(`Edit ${created[0].name}`)}]')`;
      await expect.poll(() => evaluate(`Boolean(${edit})`), { timeout: 10_000 }).toBe(true);
      await evaluate(`${edit}.click(); true`);
      await expect.poll(() => evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === 'About')?.getAttribute('aria-expanded')"), { timeout: 10_000 }).toBe("true");
      // It is scrolled into the panel's own scroll area, whole or as much of
      // it as fits; allow subpixel rounding at the edges.
      await expect.poll(() => evaluate(`(() => {
        const block = document.querySelector('[data-bot-settings-block=identity]');
        let area = block?.parentElement;
        while (area && !/auto|scroll/.test(getComputedStyle(area).overflowY)) area = area.parentElement;
        if (!block || !area) return 9999;
        const row = block.getBoundingClientRect(), box = area.getBoundingClientRect();
        return Math.max(box.top - row.top, row.top + Math.min(row.height, box.height) - box.bottom);
      })()`), { timeout: 10_000 }).toBeLessThanOrEqual(1);
    };
    await editFromMap();
    await click("About");
    await editFromMap(); // same section, already mounted, after collapse
    const mapSearch = await ui("snapshot", "--interactive");
    const mapSearchRef = Object.entries(mapSearch.refs as Record<string, { role: string; name: string }>)
      .find(([, entry]) => entry.role === "textbox" && entry.name === "Search settings");
    expect(mapSearchRef).toBeDefined();
    await ui("type", "--ref", `@${mapSearchRef![0]}`, "--text", "standing");
    expect(await evaluate("Boolean([...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === 'About'))")).toBe(false);
    await editFromMap(); // a stale search must not hide an external target
    expect(await evaluate("document.querySelector('[aria-label=\"Search settings\"]')?.value")).toBe("");
    const logs = await ui("console");
    expect((logs.messages as Array<{ type: string; text: string }>).filter((entry) => entry.type === "error")).toEqual([]);
    if (child?.connected) child.send("stop");
    await waitForExit(child, { graceMs: 30_000 });
    expect(child.exitCode).toBe(0);
    expect(existsSync(info.dataDir)).toBe(false);
    expect(existsSync(info.logPath)).toBe(true);
  }, LAUNCH_TIMEOUT_MS + 300_000);
});
