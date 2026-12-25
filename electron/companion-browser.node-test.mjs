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

// Both ends of the bridge: companion.mjs asks the sidecar over its control
// port, main.mjs answers the renderer, which shows a rejected action as an
// error (PhoneSetupFlow.tsx).
function bridge(name, channel, next) {
  const companion = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const part = (source, from, to, after = 0) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start + 1);
    assert.ok(start >= 0 && end > start, from);
    return source.slice(start, end + after).replace("export ", "");
  };
  let handle;
  const calls = [];
  const sidecar = { status: 200, body: {}, devices: [{ id: "phone-1" }], down: false };
  localOrigin.setLocalOrigin("http://127.0.0.1:49210");
  const context = vm.createContext({
    proc: {}, CONTROL_PORT: 1, AbortSignal,
    fetch: async (url, options) => {
      calls.push([options.method, new URL(url).pathname]);
      return { ok: sidecar.status < 400, status: sidecar.status, json: async () => sidecar.body };
    },
    companionState: async () => sidecar.off ? { enabled: false, devices: [] } : sidecar.down ? { enabled: true, devices: [], error: "the companion is not responding" } : { enabled: true, devices: sidecar.devices },
    ipcMain: { handle: (_channel, handler) => { handle = handler; } },
    localOnly: localOrigin.localOnly,
    desktopCompanionState: async () => ({ enabled: true }),
  });
  vm.runInContext(part(companion, "async function control(", "\n}\n", 3), context);
  vm.runInContext(part(companion, `export async function ${name}`, "\n}\n", 3), context);
  vm.runInContext(part(main, `ipcMain.handle("${channel}"`, next), context);
  const local = { senderFrame: { url: "http://127.0.0.1:49210/" } };
  sidecar.stop = () => { context.proc = null; };
  return { sidecar, calls, ask: (...args) => handle(local, ...args) };
}

test("a phone removal says whether the phone is still paired", async () => {
  const { sidecar, calls, ask } = bridge("companionRevoke", "companion:revoke", "\nfunction ");
  assert.deepEqual(await ask("phone-1"), { enabled: true });
  await ask("../other");
  assert.deepEqual(calls, [["DELETE", "/devices/phone-1"]]);
  sidecar.status = 500;
  sidecar.body = { error: "could not save the removal; the device is still paired" };
  await assert.rejects(ask("phone-1"), /^Error: The phone could not be removed\. It is still paired\.$/);
  // Removed, and only the answer was lost.
  sidecar.devices = [];
  assert.deepEqual(await ask("phone-1"), { enabled: true });
  sidecar.down = true;
  await assert.rejects(ask("phone-1"), /it is not known whether the phone is still paired/);
});

test("a phone removal is never taken as done when the sidecar went away", async () => {
  const { sidecar, calls, ask } = bridge("companionRevoke", "companion:revoke", "\nfunction ");
  // Remote access is switched off, or the sidecar exits, while the answer is
  // awaited: the state is then an empty list with no error.
  sidecar.status = 500;
  sidecar.off = true;
  await assert.rejects(ask("phone-1"), /it is not known whether the phone is still paired/);
  assert.equal(calls.length, 1);
  sidecar.stop();
  await assert.rejects(ask("phone-1"), /it is not known whether the phone is still paired/);
  assert.equal(calls.length, 1);
});

test("a cloud desktop access change that fails carries the sidecar's own message", async () => {
  const { sidecar, calls, ask } = bridge("companionCloudDesktopAccess", "companion:cloud-desktop", "ipcMain.handle(");
  assert.deepEqual(await ask("phone-1", false), { enabled: true });
  assert.deepEqual(calls, [["DELETE", "/devices/phone-1/cloud-desktop"]]);
  sidecar.status = 500;
  sidecar.body = { error: "could not save cloud desktop access" };
  await assert.rejects(ask("phone-1", true), /^Error: could not save cloud desktop access$/);
  sidecar.body = null;
  await assert.rejects(ask("phone-1", true), /companion control 500/);
});
