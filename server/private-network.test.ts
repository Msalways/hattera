import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELPER_PEER_BUSY, PrivateNetwork, PrivateNetworkBusyError, parseNetworkStatus, tailnetOrigin } from "./private-network.ts";

const directories: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const directory = () => { const path = mkdtempSync(join(tmpdir(), "hattera-network-test-")); directories.push(path); return path; };

/** A connected network whose fake helper answers each peer exchange from `reply`. */
function peerNetwork(reply: (attempt: number) => Record<string, unknown>) {
  const dir = directory();
  mkdirSync(join(dir, "private-network"), { recursive: true });
  writeFileSync(join(dir, "private-network", "settings.json"), JSON.stringify({ enabled: true }));
  const sent: unknown[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  child.stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.method !== "peer") continue;
      sent.push(message.body);
      child.stdout.write(JSON.stringify({ id: message.id, ...reply(sent.length) }) + "\n");
    }
  });
  const network = new PrivateNetwork({ dataDir: dir, port: 9876, helper: () => "packaged-helper", spawn: (() => child) as unknown as typeof spawn });
  return { network, sent };
}

describe("private network", () => {
  it("restricts peer origins to literal tailnet application addresses", () => {
    expect(tailnetOrigin("http://100.64.0.1/")).toBe("http://100.64.0.1");
    expect(tailnetOrigin("http://[fd7a:115c:a1e0::1]")).toBe("http://[fd7a:115c:a1e0::1]");
    for (const value of ["http://127.0.0.1", "http://100.64.0.1:8080", "http://100.64.0.1/api/config", "http://secret@100.64.0.1", "http://100.64.0.1?key=secret"]) expect(tailnetOrigin(value)).toBeNull();
  });
  it("accepts only official login challenges and tailnet origins", () => {
    expect(parseNetworkStatus({ state: "NeedsLogin", authorizationUrl: "https://login.tailscale.com/a/test" }, true).authorizationUrl).toContain("login.tailscale.com");
    for (const bad of ["javascript:alert(1)", "https://login.tailscale.com.evil.invalid/a", "https://secret@login.tailscale.com/a"]) {
      expect(parseNetworkStatus({ authorizationUrl: bad }, true).authorizationUrl).toBeNull();
    }
    expect(parseNetworkStatus({ state: "Running", serving: true, origin: "http://100.100.20.10" }, true).origin).toBe("http://100.100.20.10");
    for (const bad of ["http://127.0.0.1", "http://100.128.0.1", "http://evil.invalid", "http://100.64.evil.invalid"]) {
      expect(parseNetworkStatus({ state: "Running", serving: true, origin: bad }, true).origin).toBeNull();
    }
    expect(parseNetworkStatus({ state: "NeedsMachineAuth" }, true).state).toBe("approval-required");
  });

  it("says whether this computer reaches Tailscale only when its helper does", () => {
    const running = { state: "Running", serving: true, origin: "http://100.100.20.10" };
    expect(parseNetworkStatus({ ...running, online: false }, true)).toMatchObject({ state: "connected", online: false });
    expect(parseNetworkStatus({ ...running, online: true }, true).online).toBe(true);
    // An older helper.
    expect(parseNetworkStatus(running, true)).not.toHaveProperty("online");
  });

  it("stays disabled without starting a process and reports a missing package component", async () => {
    const network = new PrivateNetwork({ dataDir: directory(), port: 8799, helper: () => null });
    expect(await network.status()).toMatchObject({ enabled: false, available: false, state: "disconnected" });
    await expect(network.connect()).rejects.toThrow("does not include");
    expect(await network.status()).toMatchObject({ available: false, state: "error" });
    network.close();
  });

  it("uses private stdio for setup, preserves restart choice and logs out only its own node", async () => {
    const dir = directory();
    const calls: unknown[] = [];
    let backend = "NeedsLogin";
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    let config: Record<string, unknown> | null = null;
    child.stdin.on("data", (chunk: Buffer) => {
      const message = JSON.parse(chunk.toString());
      if (message.stateDir) { config = message; return; }
      calls.push(message.method);
      if (message.method === "login") backend = "NeedsLogin";
      if (message.method === "logout") backend = "Stopped";
      child.stdout.write(JSON.stringify({ id: message.id, result: message.method === "status" ? { state: backend, serving: backend === "Running", authorizationUrl: "https://login.tailscale.com/a/fixture", peers: [] } : {} }) + "\n");
    });
    const network = new PrivateNetwork({ dataDir: dir, port: 9876, helper: () => "packaged-helper", spawn: (() => child) as unknown as typeof spawn });
    expect(await network.connect()).toMatchObject({ state: "sign-in-required", authorizationUrl: "https://login.tailscale.com/a/fixture" });
    expect(config).toMatchObject({ upstream: "http://127.0.0.1:9876", stateDir: join(dir, "private-network", "state") });
    expect(calls).toContain("login");
    backend = "Running";
    expect((await network.status()).state).toBe("connected");
    await network.disconnect();
    expect(calls).toContain("logout");
    expect(JSON.parse(readFileSync(join(dir, "private-network", "settings.json"), "utf8"))).toEqual({ enabled: false });
    expect((await new PrivateNetwork({ dataDir: dir, port: 9876, helper: () => null }).status()).enabled).toBe(false);
    expect(JSON.stringify(config)).not.toMatch(/authKey|token|password/);
  });

  it("waits for a free peer slot when the helper is busy, then sends the exchange once", async () => {
    const { network, sent } = peerNetwork(attempt => attempt <= 3 ? { error: HELPER_PEER_BUSY } : { result: { status: 200, body: { ok: true } } });
    await expect(network.peer("http://100.64.0.1", { packet: 1 })).resolves.toEqual({ status: 200, body: { ok: true } });
    // Three refusals were never sent; the fourth attempt is the one delivery.
    expect(sent).toHaveLength(4);
    network.close();
  });

  it("keeps the busy identity through the private network layer when no slot frees in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { network, sent } = peerNetwork(() => ({ error: HELPER_PEER_BUSY }));
    const outcome = network.peer("http://100.64.0.1", { packet: 1 }).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(PrivateNetworkBusyError);
    expect(error).toMatchObject({ code: "peer-transport-busy" });
    expect(sent.length).toBeGreaterThan(1);
    network.close();
  });

  it("reports an exchange that may have reached the peer as a plain failure and never resends it", async () => {
    const { network, sent } = peerNetwork(() => ({ error: "Could not exchange shared group data." }));
    const error = await network.peer("http://100.64.0.1", { packet: 1 }).then(() => null, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PrivateNetworkBusyError);
    expect(sent).toHaveLength(1);
    network.close();
  });

  // The end-to-end tests run the second one in place of the first.
  it.each(["network/main.go", "server/testing/fake-peer-network.go"])("matches the busy reply text of %s", source => {
    const helper = readFileSync(join(import.meta.dirname, "..", source), "utf8");
    expect(helper).toContain(JSON.stringify(HELPER_PEER_BUSY));
  });
});
