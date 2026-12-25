import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import localOrigin from "./local-origin.cjs";

test("browser grant bridge is local-only and keeps the exact device and boolean", async () => {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const start = source.indexOf('ipcMain.handle("companion:browser-control"');
  const end = source.indexOf('ipcMain.handle("companion:revoke"', start);
  assert.ok(start >= 0 && end > start);
  let handle;
  const calls = [];
  localOrigin.setLocalOrigin("http://127.0.0.1:49210");
  vm.runInNewContext(source.slice(start, end), {
    ipcMain: { handle: (_channel, handler) => { handle = handler; } },
    localOnly: localOrigin.localOnly,
    companionBrowserControlAccess: (...args) => { calls.push(args); return Promise.resolve(); },
    desktopCompanionState: () => ({ enabled: true }),
  });
  const local = { senderFrame: { url: "http://127.0.0.1:49210/" } };
  assert.deepEqual(await handle(local, "phone-1", true), { enabled: true });
  await handle(local, "phone-1", false);
  assert.deepEqual(calls, [["phone-1", true], ["phone-1", false]]);
  assert.throws(() => handle({ senderFrame: { url: "https://remote.invalid/" } }, "phone-1", true), /only available/);
  assert.equal(calls.length, 2);
});

test("browser access reaches only the fixed sidecar path, refuses bad ids, and reports save failure", async () => {
  const source = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  const start = source.indexOf("export async function companionBrowserControlAccess");
  assert.ok(start >= 0);
  const calls = [];
  let fail = false;
  const context = vm.createContext({
    proc: {},
    companionState: () => ({ enabled: true }),
    control: async (...args) => { if (fail) throw new Error("save failed"); calls.push(args); },
  });
  vm.runInContext(source.slice(start).replace("export ", ""), context);
  const change = context.companionBrowserControlAccess;
  await change("phone-1", true);
  await change("phone-1", false);
  for (const id of ["../other", "phone?all=1", "a".repeat(65), "", undefined]) await change(id, true);
  assert.deepEqual(calls, [["POST", "/devices/phone-1/browser-control"], ["DELETE", "/devices/phone-1/browser-control"]]);
  fail = true;
  await assert.rejects(change("phone-1", true), /save failed/);
});

// Both ends of the bridge: companion.mjs asks the sidecar, main.mjs answers
// the renderer, which shows a rejected action as an error (PhoneSetupFlow.tsx).
for (const { name, channel, next, call, path } of [
  { name: "companionRevoke", channel: "companion:revoke", next: "\nfunction ", call: ["phone-1"], path: ["DELETE", "/devices/phone-1"] },
  { name: "companionCloudDesktopAccess", channel: "companion:cloud-desktop", next: "ipcMain.handle(", call: ["phone-1", false], path: ["DELETE", "/devices/phone-1/cloud-desktop"] },
]) {
  test(`${name} tells the owner when the sidecar could not save the change`, async () => {
    const companion = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
    const start = companion.indexOf(`export async function ${name}`);
    const end = companion.indexOf("\n}\n", start) + 3;
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const handler = main.indexOf(`ipcMain.handle("${channel}"`);
    const handlerEnd = main.indexOf(next, handler + 1);
    assert.ok(start >= 0 && end > start && handler >= 0 && handlerEnd > handler);
    let handle;
    let fail = false;
    const calls = [];
    localOrigin.setLocalOrigin("http://127.0.0.1:49210");
    const context = vm.createContext({
      proc: {},
      companionState: async () => ({ enabled: true }),
      control: async (...args) => { calls.push(args); if (fail) throw new Error("companion control 500"); },
      ipcMain: { handle: (_channel, handler) => { handle = handler; } },
      localOnly: localOrigin.localOnly,
      desktopCompanionState: async () => ({ enabled: true }),
    });
    vm.runInContext(companion.slice(start, end).replace("export ", ""), context);
    vm.runInContext(main.slice(handler, handlerEnd), context);
    const local = { senderFrame: { url: "http://127.0.0.1:49210/" } };
    assert.deepEqual(await handle(local, ...call), { enabled: true });
    await handle(local, "../other", false);
    assert.deepEqual(calls, [path]);
    fail = true;
    await assert.rejects(handle(local, ...call), /companion control 500/);
  });
}
