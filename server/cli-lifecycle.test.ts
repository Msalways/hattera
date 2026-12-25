import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWorkspaceRunning, main, openSignedIn, openSignInLink, parseArgs, qrToString, runOnboardingCommand, runOpen, runPair, runServe, runSessions, serveUntilStopped, type CliOptions } from "./cli.ts";
import { AFTER_ERROR_RESTART, ERROR_RESTART_EXIT_CODE, GAVE_UP_EXIT_CODE } from "./restart.ts";

const mocks = vi.hoisted(() => ({
  // the fleet path is off in these tests: no credential in the environment
  fleetCredential: vi.fn(() => null),
  fleetAccess: vi.fn(),
  FLEET_CREDENTIAL_ENV: "OMB_INSTALLATION_CREDENTIAL",
  denyLogOpen: false,
  spawn: vi.fn(),
  tailscaleStatus: vi.fn(), tailscaleServe: vi.fn(), tailscaleServeOff: vi.fn(),
  createTunnelAccount: vi.fn(), createTunnelOrigin: vi.fn(), cleanupTunnelOrigin: vi.fn(),
  describeTunnelAccount: vi.fn(), tunnelAccess: vi.fn(), ensureCloudflared: vi.fn(),
  guardianEntry: vi.fn(), startTunnel: vi.fn(),
  terminalForeground: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), spawn: mocks.spawn,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      if (mocks.denyLogOpen && String(args[0]).endsWith(".log")) {
        throw Object.assign(new Error("Fixture log permission denied"), { code: "EACCES" });
      }
      return fs.openSync(...args);
    },
  };
});
vi.mock("./tailscale.ts", () => ({
  tailscaleStatus: mocks.tailscaleStatus, tailscaleServe: mocks.tailscaleServe,
  tailscaleServeOff: mocks.tailscaleServeOff, explainTailscaleFailure: (failure: string) => failure,
}));
vi.mock("./tunnel.ts", () => ({ ...mocks, describeTunnelState: () => "Fixture tunnel" }));
// Never the real terminal of whoever runs the tests.
vi.mock("./terminal-foreground.ts", () => ({ terminalForeground: mocks.terminalForeground }));
vi.mock("./browser-engine.ts", () => ({
  browserEngineStatus: () => ({ kind: "ready" }), describeBrowserEngine: () => "Fixture browser ready",
}));
vi.mock("./cli-setup.ts", () => ({
  runSetup: () => { throw new Error("An existing workspace must not rerun setup"); },
}));

/** The ways to sign in beside the terminal and hattera open, when there is none. */
const NO_OTHER_WAY = { setupCode: "none", accountSignIn: false, pairingCode: false } as const;
const workspaceId = "4e406646-1030-4613-8878-e227ab722ffc";
const childPid = process.pid + 1;
const ttyDescriptors = [process.stdin, process.stdout].map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
let dataDir: string;
let options: CliOptions;
let signalListeners: Map<NodeJS.Signals, Set<unknown>>;
const children: ChildProcess[] = [];

function childProcess(stdio: unknown[] = []): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: childPid,
    stdio,
    kill: vi.fn((signal: NodeJS.Signals) => {
      queueMicrotask(() => child.emit("exit", null, signal));
      return true;
    }),
  }) as unknown as ChildProcess;
  children.push(child);
  return child;
}

// Invoke only the handler installed by runServe, never signal the test runner
// or another process. The child is an EventEmitter, not a real subprocess.
function interrupt(): void {
  const handlers = process.listeners("SIGINT").filter((handler) => !signalListeners.get("SIGINT")?.has(handler));
  expect(handlers).toHaveLength(1);
  handlers[0]!("SIGINT");
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.denyLogOpen = false;
  mocks.terminalForeground.mockResolvedValue("unknown");
  dataDir = mkdtempSync(join(process.env.HOME!, "cli-lifecycle-"));
  options = { command: "serve", port: 18451, dataDir, tailscale: false, tunnel: false, client: false, pair: false, json: false, guided: true, open: false };
  signalListeners = new Map(["SIGINT", "SIGTERM"].map((signal) => [signal as NodeJS.Signals, new Set(process.listeners(signal))]));
  mocks.spawn.mockImplementation(() => childProcess());
  mocks.tailscaleStatus.mockResolvedValue({ status: { cli: "/fixture/tailscale", dnsName: "fixture.tail.test", addresses: [], backendState: "Running" } });
  mocks.tailscaleServe.mockResolvedValue({ origin: "https://fixture.tail.test" });
  mocks.tailscaleServeOff.mockResolvedValue(undefined);
  mocks.createTunnelAccount.mockReturnValue({ credentials: { status: "available", read: () => ({}) }, service: { retry: async () => ({}), restore: async () => ({}), dispose: vi.fn() } });
  mocks.describeTunnelAccount.mockReturnValue({ email: "fixture@example.test" });
  mocks.tunnelAccess.mockReturnValue({ endpoint: "https://fixture.openmausbot.test" });
  mocks.ensureCloudflared.mockResolvedValue("/fixture/cloudflared");
  mocks.guardianEntry.mockReturnValue("/fixture/guardian");
  mocks.createTunnelOrigin.mockReturnValue({ socketPath: join(dataDir, "fixture.sock") });
  mocks.startTunnel.mockReturnValue({ started: Promise.resolve(), stop: vi.fn().mockResolvedValue(undefined) });
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected fixture request"); }));
});

afterEach(() => {
  for (const child of children.splice(0)) child.emit("exit", 0, null);
  for (const [signal, before] of signalListeners) {
    for (const listener of process.listeners(signal)) if (!before.has(listener)) process.removeListener(signal, listener);
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const [index, stream] of [process.stdin, process.stdout].entries()) {
    const descriptor = ttyDescriptors[index];
    if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
    else Reflect.deleteProperty(stream, "isTTY");
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe("CLI startup lifecycle", () => {
  it("does not enable Tailscale or spawn a server when guided logs cannot be opened", async () => {
    mocks.denyLogOpen = true;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 503 })));
    await expect(runServe({ ...options, tailscale: true }, vi.fn())).rejects.toMatchObject({ code: "EACCES" });
    expect(mocks.tailscaleServe).not.toHaveBeenCalled();
    expect(mocks.tailscaleServeOff).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("turns Tailscale back off if spawning the server fails after enabling serve", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 503 })));
    mocks.spawn.mockImplementation(() => { throw new Error("Fixture spawn failure"); });
    await expect(runServe({ ...options, tailscale: true }, vi.fn())).rejects.toThrow("Fixture spawn failure");
    expect(mocks.tailscaleServe).toHaveBeenCalledOnce();
    expect(mocks.tailscaleServeOff).toHaveBeenCalledOnce();
    expect(mocks.tailscaleServeOff).toHaveBeenCalledWith(expect.objectContaining({ dnsName: "fixture.tail.test" }));
  });

  it("reports a Tailscale endpoint that could not be removed on shutdown", async () => {
    let healthRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++healthRequests === 1
      ? Response.json({}, { status: 503 })
      : Response.json({ app: "openmausbot", pid: childPid }))));
    mocks.tailscaleServeOff.mockRejectedValue(new Error("fixture Serve failure"));
    const log = vi.fn((line: string) => { if (line.includes("Keep this terminal open")) interrupt(); });
    expect(await runServe({ ...options, tailscale: true }, log)).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("could not turn off Serve"));
  });

  /** Servers that come up and then stop for an internal error, telling their
   * launcher in one line, which arrives after their exit does. */
  function failingServers(error: string): void {
    let up = false;
    vi.stubGlobal("fetch", vi.fn(async () => up ? Response.json({ app: "openmausbot", pid: childPid }) : Response.json({}, { status: 503 })));
    mocks.spawn.mockImplementation(() => {
      const notice = new PassThrough();
      const child = childProcess([null, null, null, notice]);
      up = true;
      setTimeout(() => { up = false; child.emit("exit", ERROR_RESTART_EXIT_CODE, null); setTimeout(() => notice.end(`${error}\n`), 5); }, 30);
      return child;
    });
  }

  it("says the error itself when the server's log is a file, as it restarts and when it gives up", async () => {
    failingServers("Error (ENOSPC): no space left on device");
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => { printed.push(String(line).trim()); });
    vi.spyOn(console, "error").mockImplementation((line) => { printed.push(String(line).trim()); });
    expect(await serveUntilStopped(options, undefined, () => 0, async () => true)).toBe(GAVE_UP_EXIT_CODE);
    expect(mocks.spawn).toHaveBeenCalledTimes(6);
    expect(mocks.spawn.mock.calls[0]![2]).toMatchObject({ env: { OMB_CLI_NOTICE_FD: "3" }, stdio: ["pipe", expect.any(Number), expect.any(Number), "pipe"] });
    const said = printed.filter((line) => /ENOSPC|gave up|is restarting/.test(line));
    expect(said.slice(0, 2)).toEqual([`Hattera is restarting after an internal error in 1 s. ${AFTER_ERROR_RESTART}`, "Error (ENOSPC): no space left on device"]);
    expect(said.at(-2)).toMatch(/^Hattera gave up after 5 restarts in a row, the last run ended by an internal error\. Details: .*server-.*\.log$/);
    expect(said.at(-1)).toBe("Error (ENOSPC): no space left on device");
    expect(printed.join("\n")).not.toContain("could not start");
  }, 30_000);

  it("stays stopped when told to stop while the server restarts for an error", async () => {
    let up = false;
    vi.stubGlobal("fetch", vi.fn(async () => up ? Response.json({ app: "openmausbot", pid: childPid }) : Response.json({}, { status: 503 })));
    mocks.spawn.mockImplementation(() => {
      const child = childProcess();
      up = true;
      // Already on its way out for an error as the signal comes.
      vi.mocked(child.kill).mockImplementation(() => { queueMicrotask(() => child.emit("exit", ERROR_RESTART_EXIT_CODE, null)); return true; });
      return child;
    });
    vi.spyOn(console, "log").mockImplementation((line) => { if (String(line).includes("Keep this terminal open")) interrupt(); });
    expect(await serveUntilStopped(options)).toBe(0);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it.each(["its address closes", "its notice is read"])("is not started again when told to stop as %s after an error", async (when) => {
    let up = false;
    vi.stubGlobal("fetch", vi.fn(async () => up ? Response.json({ app: "openmausbot", pid: childPid }) : Response.json({}, { status: 503 })));
    const notice = new PassThrough();
    mocks.spawn.mockImplementation(() => { up = true; return childProcess(when === "its notice is read" ? [null, null, null, notice] : []); });
    // The signal comes after the server's exit is known: as the connector
    // closes, or as the last of its notice is read.
    mocks.tailscaleServeOff.mockImplementation(async () => {
      await new Promise((done) => setTimeout(done, 5));
      if (when === "its address closes") interrupt();
      else setTimeout(() => { interrupt(); notice.destroy(); }, 20);
    });
    const wait = vi.fn(async () => true);
    vi.spyOn(console, "log").mockImplementation((line) => {
      if (String(line).includes("Keep this terminal open")) { up = false; children[0]!.emit("exit", ERROR_RESTART_EXIT_CODE, null); }
    });
    expect(await serveUntilStopped({ ...options, tailscale: true }, undefined, () => 0, wait)).toBe(0);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: "success", result: { origin: "https://fixture.tail.test" } },
    { outcome: "failure", result: { failure: "unknown" } },
  ])("cleans up and never spawns when Tailscale returns $outcome after startup cancellation", async ({ result }) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status: 503 })));
    mocks.tailscaleServe.mockImplementation(async () => {
      await Promise.resolve();
      interrupt();
      return result;
    });
    expect(await runServe({ ...options, tailscale: true }, vi.fn())).toBe(130);
    expect(mocks.tailscaleServe).toHaveBeenCalledOnce();
    expect(mocks.tailscaleServeOff).toHaveBeenCalledOnce();
    expect(mocks.tailscaleServeOff).toHaveBeenCalledWith(expect.objectContaining({ dnsName: "fixture.tail.test" }));
    expect(mocks.spawn).not.toHaveBeenCalled();
    for (const [signal, before] of signalListeners) {
      expect(process.listeners(signal).filter((handler) => !before.has(handler))).toEqual([]);
    }
  });

  it("does not start a tunnel after SIGINT during the final readiness response", async () => {
    let healthRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(`http://127.0.0.1:${options.port}/api/health`);
      healthRequests++;
      if (healthRequests === 1) return Response.json({}, { status: 503 });
      if (healthRequests === 3) interrupt();
      return Response.json({ app: "openmausbot", pid: childPid });
    }));
    expect(await runServe({ ...options, tunnel: true }, vi.fn())).toBe(0);
    expect(healthRequests).toBe(3);
    expect(mocks.startTunnel).not.toHaveBeenCalled();
    expect(children[0]!.kill).toHaveBeenCalledWith("SIGTERM");
    expect(mocks.cleanupTunnelOrigin).toHaveBeenCalledOnce();
  });

  it("hands the running tunnel to background endpoint recovery and takes it back on stop", async () => {
    let healthRequests = 0;
    // Nothing answers before serve starts its server; then it is up.
    vi.stubGlobal("fetch", vi.fn(async () => (++healthRequests === 1
      ? Response.json({}, { status: 503 })
      : Response.json({ app: "openmausbot", pid: childPid }))));
    const service = { retry: vi.fn(async () => ({})), restore: vi.fn(), dispose: vi.fn() };
    mocks.createTunnelAccount.mockReturnValue({ credentials: { status: "available", read: () => ({}) }, service });
    const running = { started: Promise.resolve(), stop: vi.fn().mockResolvedValue(undefined) };
    mocks.startTunnel.mockImplementation(() => {
      setTimeout(interrupt, 10);
      return running;
    });
    let servingAtRestore: unknown = "not called";
    service.restore.mockImplementation(async () => {
      servingAtRestore = recovery().running();
      return {};
    });
    const recovery = () => mocks.createTunnelAccount.mock.calls[0]![0].recovery as { running(): unknown };

    expect(await runServe({ ...options, tunnel: true }, vi.fn())).toBe(0);
    expect(mocks.startTunnel).toHaveBeenCalledOnce();
    expect(service.restore).toHaveBeenCalledOnce();
    expect(servingAtRestore).toBe(running);
    expect(recovery().running()).toBeNull();
    expect(service.dispose).toHaveBeenCalled();
    expect(running.stop).toHaveBeenCalledOnce();
  });

  it("reopens a matching desktop workspace even when its server PID differs from the lease owner", async () => {
    writeFileSync(join(dataDir, "environment-id"), workspaceId);
    writeFileSync(join(dataDir, "openmausbot-server.lease"), JSON.stringify({
      version: 1, pid: process.pid, host: hostname(), token: workspaceId, createdAt: Date.now(),
    }));
    vi.stubEnv("OMB_DATA_DIR", process.env.OMB_DATA_DIR);
    for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/health")
      ? Response.json({ app: "openmausbot", pid: childPid })
      : String(url).endsWith("/api/auth/browser-signin")
        ? Response.json({ code: "desktop_app", error: "The desktop app is already signed in on this computer." }, { status: 403 })
        : Response.json({ environmentId: workspaceId })));
    const start = vi.fn();
    const system = vi.fn().mockResolvedValue(true);
    const io = { log: vi.fn(), error: vi.fn(), ask: vi.fn() };
    expect(await runOnboardingCommand({ ...options, command: "start", open: true }, io, start, { system })).toBe(0);
    // The plain address only after the server refused a link, and never silently.
    expect(system.mock.calls).toEqual([[`http://127.0.0.1:${options.port}`]]);
    expect(io.log).toHaveBeenCalledWith("Opened Hattera without a new sign-in link: The desktop app is already signed in on this computer.");
    expect(start).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("does not mistake another workspace on the same port for this one", async () => {
    writeFileSync(join(dataDir, "environment-id"), workspaceId);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ app: "openmausbot", pid: childPid }))
      .mockResolvedValueOnce(Response.json({ environmentId: "different-workspace" })));
    expect(await isWorkspaceRunning(options)).toBe(false);
  });

  it.each(["mismatched", "unreachable"])("never mints a phone code for a %s public endpoint", async (failure) => {
    let healthRequests = 0;
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const address = String(url);
      requests.push(address);
      expect(init?.method).not.toBe("POST");
      if (address.endsWith("/api/health")) {
        return ++healthRequests === 1 ? Response.json({}, { status: 503 }) : Response.json({ app: "openmausbot", pid: childPid });
      }
      if (address.startsWith("https://")) {
        if (failure === "unreachable") throw new Error("Fixture endpoint offline");
        return Response.json({ environmentId: "another-workspace" });
      }
      return Response.json({ environmentId: workspaceId });
    }));
    const log = vi.fn((line: string) => { if (line.includes("Keep this terminal open")) interrupt(); });
    expect(await runServe({ ...options, pair: true, phone: "android", publicUrl: "https://fixture.example.test" }, log)).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no phone pairing code was created"));
    expect(requests.some((url) => url.includes("/api/auth/pairing"))).toBe(false);
    expect(requests).toContain("https://fixture.example.test/.well-known/openmausbot/environment");
  });

  it("offers Android client pairing only after verifying the same workspace, without claiming it is connected", async () => {
    const origin = "https://fixture.example.test";
    const code = "ABCD-EFGH-JKLM";
    const expiresAt = Date.now() + 300_000;
    const pairingUrl = `${origin}/pair#code=${code}`;
    // A real server mints both encodings of one window; Android can only scan
    // the openmausbot:// one (android/core Connection.kt).
    const credential = `omb_pair_${"a".repeat(43)}`;
    const inviteUrl = `openmausbot://pair?address=${encodeURIComponent(origin)}&token=${credential}&name=fixture`;
    let healthRequests = 0;
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const address = String(url);
      if (address.endsWith("/api/health")) {
        return ++healthRequests === 1 ? Response.json({}, { status: 503 }) : Response.json({ app: "openmausbot", pid: childPid });
      }
      if (address === `http://127.0.0.1:${options.port}/api/auth/browser-signin`) return Response.json({ credential, expiresAt });
      if (address === `http://127.0.0.1:${options.port}/api/auth/pairing`) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ label: "Android", scopes: ["client"] });
        // A server started without OMB_PUBLIC_URL: it mints the credential but
        // cannot name itself, so it returns no links at all. The CLI was told
        // the public address with --public-url and must build both from that.
        return Response.json({ code, url: null, expiresAt, credential, serverName: "fixture", hint: "set OMB_PUBLIC_URL" });
      }
      expect(address).toMatch(/\/\.well-known\/openmausbot\/environment$/);
      expect(init?.method).not.toBe("POST");
      expect(init?.body).toBeUndefined();
      return Response.json({ environmentId: workspaceId });
    });
    vi.stubGlobal("fetch", fetcher);
    const log = vi.fn((line: string) => { if (line.includes("Keep this terminal open")) interrupt(); });
    expect(await runServe({ ...options, pair: true, phone: "android", publicUrl: origin }, log)).toBe(0);
    const requests = fetcher.mock.calls.map(([url]) => String(url));
    const pairingRequest = `http://127.0.0.1:${options.port}/api/auth/pairing`;
    expect(requests.filter((url) => url === pairingRequest)).toHaveLength(1);
    expect(requests).toContain(`http://127.0.0.1:${options.port}/.well-known/openmausbot/environment`);
    expect(requests).toContain(`${origin}/.well-known/openmausbot/environment`);
    expect(requests.indexOf(`${origin}/.well-known/openmausbot/environment`)).toBeLessThan(requests.indexOf(pairingRequest));
    const output = log.mock.calls.map(([line]) => line).join("\n");
    expect(output).toContain(`pairing code:  ${code}`);
    expect(output).toContain(`expires:       ${new Date(expiresAt).toLocaleTimeString()} (single use)`);
    expect(output).toContain(`web browser:   ${pairingUrl}`);
    expect(output).toMatch(/[▀▄█]/);
    expect(output).toContain(`Or open ${origin}/pair on your phone and enter the code.`);
    expect(output).toContain("On Android, open the Hattera app and scan the QR with its pairing scanner.");
    // The QR rendered for an Android phone must be the app-scheme invite, not
    // the https link its scanner rejects.
    expect(output).toContain(qrToString(inviteUrl));
    expect(output).not.toContain(qrToString(pairingUrl));
    expect(output).toContain("client access: chat and approvals, not settings or pairing administration");
    expect(output).toContain("Scanning a QR does not mean the phone is paired.");
    expect(output).toContain("Waiting for you to connect on the phone.");
    expect(output).not.toMatch(/pairing complete|phone (?:is |successfully )?connected|paired successfully/i);
  });
});

describe("the owner's browser sign-in", () => {
  const credential = `omb_pair_${"k".repeat(43)}`;
  const terminal = (stdout: boolean, stdin = false) => {
    Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true });
    Object.defineProperty(process.stdin, "isTTY", { value: stdin, configurable: true });
  };
  /** A server that comes up, and answers the sign-in route with a link only
   * for a request carrying `secret()`. */
  const server = (secret: () => string | undefined) => {
    let healthRequests = 0;
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const address = String(url);
      if (address.endsWith("/api/health")) return ++healthRequests === 1 ? Response.json({}, { status: 503 }) : Response.json({ app: "openmausbot", pid: childPid });
      expect(address).toBe(`http://127.0.0.1:${options.port}/api/auth/browser-signin`);
      const presented = (init?.headers as Record<string, string> | undefined)?.["x-openmausbot-cli-owner"];
      return presented !== undefined && presented === secret()
        ? Response.json({ credential, expiresAt: Date.now() + 60_000 })
        : Response.json({ error: "Pip is working" }, { status: 409 });
    });
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  };
  const withStdin = () => {
    const written: string[] = [];
    mocks.spawn.mockImplementation(() => Object.assign(childProcess(), { stdin: { on: vi.fn(), write: vi.fn((chunk: string) => { written.push(chunk); return true; }) } }));
    return written;
  };
  const serve = async (overrides: Partial<CliOptions>) => {
    const log = vi.fn((line: string) => { if (line.includes("stop with Ctrl+C") || line.includes("Keep this terminal open")) interrupt(); });
    expect(await runServe({ ...options, guided: false, ...overrides }, log)).toBe(0);
    return log.mock.calls.map(([line]) => line).join("\n");
  };

  it("hands the server its secret on stdin only, and shows the link on a terminal", async () => {
    terminal(true);
    const written = withStdin();
    const secret = () => written[0]?.trim();
    const fetcher = server(secret);
    const output = await serve({});
    expect(written.slice(1)).toEqual(["enter off\n"]);
    expect(secret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Never in the server's environment or arguments: every engine inherits the one, and any process lists the other.
    const [command, args, spawnOptions] = mocks.spawn.mock.calls[0]!;
    expect(JSON.stringify([command, args])).not.toContain(secret()!);
    expect(JSON.stringify(spawnOptions.env)).not.toContain(secret()!);
    expect(spawnOptions.env.OMB_CLI_OWNER_STDIN).toBe("1");
    // Nobody can press Enter here: stdin is not a terminal, so the server is told so, and these lines do not ask for it.
    expect(output).not.toMatch(/press Enter/i);
    expect(spawnOptions.stdio[0]).toBe("pipe");
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/api/auth/browser-signin"))).toBe(true);
    expect(output).toContain(`sign in this browser:  http://127.0.0.1:${options.port}/pair#signin=${credential}`);
    expect(output).toContain("works once, within a minute");
  });

  it.each([
    { openCommand: true, later: "hattera pair --label" },
    { openCommand: false, later: "Settings → Remote access, in a signed-in browser" },
    { openCommand: null, later: null },
  ])("names the way to pair another device that this server answers (hattera open works: $openCommand)", async ({ openCommand, later }) => {
    terminal(true);
    withStdin();
    let healthRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const address = String(url);
      if (address.endsWith("/api/health")) return ++healthRequests === 1 ? Response.json({}, { status: 503 }) : Response.json({ app: "openmausbot", pid: childPid });
      if (address.endsWith("/environment")) return Response.json(openCommand === null ? {} : { localSignIn: { servingTerminal: false, openCommand, port: options.port, ...NO_OTHER_WAY } });
      if (address.endsWith("/api/auth/pairing")) return Response.json({ code: "ABCD-EFGH-JKLM", expiresAt: Date.now() + 300_000, url: null });
      return Response.json({ credential, expiresAt: Date.now() + 60_000 });
    }));
    const output = await serve({ pair: true });
    expect(output).toContain("ABCD-EFGH-JKLM");
    if (later) expect(output).toContain(`another device later:  ${later}`);
    else expect(output).not.toContain("another device later");
  });

  it.each(["on", "off", "unknown"])("tells the server whether Enter in its terminal gives a link, and asks for Enter only then (%s)", async (state) => {
    terminal(true, true);
    const input = Object.assign(new PassThrough(), { isTTY: true });
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
    mocks.terminalForeground.mockResolvedValue(state);
    const written = withStdin();
    const fetcher = server(() => written[0]?.trim());
    const mints = () => fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/browser-signin")).length;
    let toldWhileServing: string[] = [];
    const log = vi.fn((line: string) => {
      if (!line.includes("stop with Ctrl+C")) return;
      toldWhileServing = written.slice(1);
      if (state !== "on") return interrupt();
      input.write("\n");
      void vi.waitFor(() => expect(mints()).toBe(2)).finally(interrupt);
    });
    expect(await runServe({ ...options, guided: false }, log)).toBe(0);
    // The server starts out not knowing, so that is not said.
    expect(toldWhileServing).toEqual(state === "unknown" ? [] : [`enter ${state}\n`]);
    expect(mints()).toBe(state === "on" ? 2 : 1);
    const output = log.mock.calls.join("\n");
    expect(output).toContain("sign in this browser:");
    if (state === "on") expect(output).toContain("press Enter here for a new one");
    else expect(output).not.toMatch(/press Enter/i);
    // Not known: Enter is not read, and the person is told so.
    if (state === "unknown") expect(output).toContain("Enter gives no new link here yet");
    else expect(output).not.toContain("Enter gives no new link here yet");
  });

  /** Serve on this terminal, end the first server with an error once it runs, and stop the second. */
  const restartOnce = async (state: string) => {
    terminal(true, true);
    vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(new PassThrough(), { isTTY: true }) as unknown as typeof process.stdin);
    mocks.terminalForeground.mockResolvedValue(state);
    const told: string[][] = [];
    let up = false;
    mocks.spawn.mockImplementation(() => {
      const written: string[] = [];
      told.push(written);
      up = true;
      return Object.assign(childProcess(), { stdin: { on: vi.fn(), write: vi.fn((chunk: string) => { written.push(chunk); return true; }) } });
    });
    const fetcher = vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/health")
      ? up ? Response.json({ app: "openmausbot", pid: childPid }) : Response.json({}, { status: 503 })
      : Response.json({ credential, expiresAt: Date.now() + 60_000 }));
    vi.stubGlobal("fetch", fetcher);
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => {
      printed.push(String(line));
      if (!String(line).includes("stop with Ctrl+C")) return;
      if (children.length > 1) return interrupt();
      up = false;
      children[0]!.emit("exit", ERROR_RESTART_EXIT_CODE, null);
    });
    expect(await serveUntilStopped({ ...options, guided: false }, undefined, () => 0, async () => true)).toBe(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    const mints = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/browser-signin")).length;
    return { told, printed, mints };
  };

  it.each(["on", "off"])("shows no second link after an internal error, and tells the new server about Enter again (%s)", async (state) => {
    const { told, printed, mints } = await restartOnce(state);
    expect(mints).toBe(1);
    expect(printed.filter((line) => line.includes("sign in this browser:"))).toHaveLength(1);
    expect(printed.filter((line) => line === "Press Enter here for a new sign-in link.")).toHaveLength(state === "on" ? 1 : 0);
    for (const written of told) {
      expect(written[0]).toMatch(/^[A-Za-z0-9_-]{43}\n$/);
      expect(written[1]).toBe(`enter ${state}\n`);
    }
    expect(told[0]![0]).not.toBe(told[1]![0]);
  });

  it("keeps the server's own words when browsers sign in somewhere else, as on a hosted workspace", async () => {
    terminal(true);
    withStdin();
    let healthRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/health")
      ? ++healthRequests === 1 ? Response.json({}, { status: 503 }) : Response.json({ app: "openmausbot", pid: childPid })
      : Response.json({ code: "workspace_portal", error: "Sign in through the workspace portal." }, { status: 403 })));
    const output = await serve({});
    expect(output).toContain("No new sign-in link: Sign in through the workspace portal.");
    expect(output).not.toMatch(/setup code|pairing code|press Enter/i);
  });

  it("keeps the link out of a log that stdout was redirected to", async () => {
    terminal(false);
    const written = withStdin();
    server(() => written[0]?.trim());
    const output = await serve({});
    expect(output).not.toContain("omb_pair_");
    expect(output).toContain("A browser sign-in link is shown only in a terminal");
  });

  it("explains a refused link and keeps the server running", async () => {
    terminal(true);
    withStdin();
    server(() => "not the secret");
    const output = await serve({});
    expect(output).toContain("No new sign-in link: Pip is working");
  });

  it("opens the link through a private file, never on the opener's command line, and removes the file when it cannot", async () => {
    const link = { url: `http://127.0.0.1:${options.port}/pair#signin=${credential}`, expiresAt: Date.now() + 60_000 };
    const targets: string[] = [];
    expect(await openSignInLink(link, dataDir, { open: async (target) => {
      targets.push(target);
      // Windows has no POSIX permission bits (stat reports 0o666 and 0o777);
      // there the private data folder's ACL keeps the page to its owner.
      if (process.platform !== "win32") {
        expect(statSync(target).mode & 0o777).toBe(0o600);
        expect(statSync(join(dataDir, "browser-signin")).mode & 0o777).toBe(0o700);
      }
      const page = readFileSync(target, "utf8");
      expect(page).toContain(`location.replace(${JSON.stringify(link.url)})`);
      expect(page).toContain('<meta name="referrer" content="no-referrer">');
      return false;
    } })).toBe(false);
    expect(targets).toHaveLength(1);
    expect(targets[0]).not.toContain("omb_pair_");
    expect(existsSync(targets[0]!)).toBe(false);
    // Opened: the page stays until the link has expired, then a later run sweeps it.
    let opened = "";
    expect(await openSignInLink(link, dataDir, { open: async (target) => { opened = target; return true; } })).toBe(true);
    expect(existsSync(opened)).toBe(true);
    await openSignInLink(link, dataDir, { open: async () => false, now: () => Date.now() + 10 * 60_000 });
    expect(readdirSync(join(dataDir, "browser-signin"))).toEqual([]);
  });

  it("hattera open: only against a running server, and says why a link was refused", async () => {
    const io = { log: vi.fn(), error: vi.fn(), ask: vi.fn() };
    const open = vi.fn(async () => true);
    let refusal: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connection refused"); }));
    expect(await runOpen({ ...options, open: undefined }, io, open)).toBe(1);
    expect(io.error).toHaveBeenCalledWith(expect.stringContaining(`No Hattera server answers on http://127.0.0.1:${options.port}`));
    expect(open).not.toHaveBeenCalled();

    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/health")
      ? Response.json({ app: "openmausbot", pid: childPid })
      : Response.json({ error: "server words", code: "widen_needs_person", workingBots: ["Pip"], ...refusal }, { status: 409 })));
    const again = `hattera open --port ${options.port} once no bot is working.`;
    refusal = { signIn: { servingTerminal: true, openCommand: true, port: options.port, ...NO_OTHER_WAY } };
    expect(await runOpen({ ...options, open: undefined }, io, open)).toBe(1);
    expect(io.error).toHaveBeenLastCalledWith(`No new sign-in link: Pip is working. Press Enter in the terminal where Hattera runs, or run ${again}`);
    refusal = { signIn: { servingTerminal: false, openCommand: true, port: options.port, ...NO_OTHER_WAY } };
    expect(await runOpen({ ...options, open: undefined }, io, open)).toBe(1);
    expect(io.error).toHaveBeenLastCalledWith(`No new sign-in link: Pip is working. Run ${again}`);
    // A server too old to say is sent nowhere it may not have.
    refusal = {};
    expect(await runOpen({ ...options, open: undefined }, io, open)).toBe(1);
    expect(io.error).toHaveBeenLastCalledWith("No new sign-in link: Pip is working. Try again once no bot is working.");
    // This command only signs in: it opens no browser that is not signed in.
    expect(open).not.toHaveBeenCalled();
  });

  it.each([true, false])("a server that does not trust local commands names its terminal only when it has one (%s)", async (servingTerminal) => {
    const fetcher = vi.fn(async () => Response.json({ code: "service_trust", error: "server words", signIn: { servingTerminal, openCommand: false, port: options.port, ...NO_OTHER_WAY } }, { status: 403 }));
    vi.stubGlobal("fetch", fetcher);
    const { outcome, lines } = await openSignedIn({ port: options.port, dataDir, open: true, terminal: true, openUnsigned: true }, async () => true);
    expect(outcome).toBe("failed");
    expect(lines).toHaveLength(1);
    // With no way it knows of, it names none.
    expect(lines[0]!.endsWith(servingTerminal ? " To sign a browser in: press Enter in the terminal where Hattera runs." : "a command run on this computer.")).toBe(true);
    expect(lines[0]).not.toContain("hattera open");
    if (!servingTerminal) expect(lines[0]).not.toMatch(/press Enter/i);
    // The refusal says it all: nothing is asked a second time.
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each(["pair", "sessions"] as const)("hattera %s reads a refusal as a refusal, and passes on the server's ways to sign in", async (command) => {
    terminal(true, true);
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith("/api/health") ? Response.json({ app: "openmausbot", pid: childPid })
      : Response.json({ code: "service_trust", error: "server words", signIn: { servingTerminal: false, openCommand: false, port: options.port, ...NO_OTHER_WAY, pairingCode: true } }, { status: 403 })));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await (command === "pair" ? runPair : runSessions)({ ...options, command })).toBe(1);
    const said = [...error.mock.calls, ...log.mock.calls].join("\n");
    expect(said).toContain("does not treat commands on this computer as its owner");
    expect(said).toContain("make a pairing code in a browser that is already signed in");
    // A server that serves a public address is not told off as local only, nor its owner to stop it.
    expect(said).not.toMatch(/only on this computer|Stop the server|setup code/);
  });

  it("does not read a refusal by its words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "forbidden: on this shared server" }, { status: 403 })));
    const { lines } = await openSignedIn({ port: options.port, dataDir, open: true, terminal: true, openUnsigned: true }, async () => true);
    expect(lines).toEqual(["Opened Hattera without a new sign-in link: forbidden: on this shared server"]);
  });

  it("still gives a way in when the private sign-in page cannot be written", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ credential, expiresAt: Date.now() + 60_000 })));
    // A file where the folder belongs.
    writeFileSync(join(dataDir, "browser-signin"), "");
    const system = vi.fn(async (_target: string) => true);
    const request = { port: options.port, dataDir, open: true, openUnsigned: true };
    const shown = await openSignedIn({ ...request, terminal: true }, system);
    expect(shown.outcome).toBe("shown");
    expect(shown.lines[0]).toContain("The sign-in page could not be written");
    expect(shown.lines).toContain(`sign in this browser:  http://127.0.0.1:${options.port}/pair#signin=${credential}`);
    expect(system).not.toHaveBeenCalled();
    const unsigned = await openSignedIn({ ...request, terminal: false }, system);
    expect(system.mock.calls).toEqual([[`http://127.0.0.1:${options.port}`]]);
    expect(unsigned.outcome).toBe("failed");
    expect(unsigned.lines.join("\n")).toContain("The sign-in page could not be written");
    expect(unsigned.lines.join("\n")).not.toContain("omb_pair_");
  });

  it("hattera open: opens a fresh single-use link, or prints it with --no-open", async () => {
    const io = { log: vi.fn(), error: vi.fn(), ask: vi.fn() };
    const pages: string[] = [];
    const open = vi.fn(async (target: string) => { pages.push(readFileSync(target, "utf8")); return true; });
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return String(url).endsWith("/api/health") ? Response.json({ app: "openmausbot", pid: childPid }) : Response.json({ credential, expiresAt: Date.now() + 60_000 });
    }));
    const parsed = parseArgs(["open", "--port", String(options.port), "--data-dir", dataDir], {});
    expect(parsed).toMatchObject({ command: "open" });
    expect(await runOpen(parsed as CliOptions, io, open)).toBe(0);
    expect(pages).toEqual([expect.stringContaining(`http://127.0.0.1:${options.port}/pair#signin=${credential}`)]);
    // A separate command holds no serving secret: the server decides on a bare local request.
    expect(requests.find((request) => request.url.endsWith("/api/auth/browser-signin"))?.headers).not.toHaveProperty("x-openmausbot-cli-owner");

    terminal(true);
    open.mockClear();
    expect(await runOpen({ ...(parsed as CliOptions), open: false }, io, open)).toBe(0);
    expect(open).not.toHaveBeenCalled();
    expect(io.log).toHaveBeenCalledWith(`sign in this browser:  http://127.0.0.1:${options.port}/pair#signin=${credential}`);
    terminal(false);
    expect(await runOpen({ ...(parsed as CliOptions), open: false }, io, open)).toBe(1);
  });
});

describe("every way to open Hattera signs the browser in", () => {
  const credential = `omb_pair_${"w".repeat(43)}`;
  const port = 18461;
  const signInUrl = `http://127.0.0.1:${port}/pair#signin=${credential}`;
  const plainUrl = `http://127.0.0.1:${port}`;
  let running: boolean;
  let working: string[];
  let refusal: Response | null;
  let mints: number;
  /** What the system opener was handed, and the page's text when it was a file. */
  let opened: Array<{ target: string; page: string }>;
  let stdout: string[];
  let stderr: string[];

  const terminal = (out: boolean, err = out) => {
    vi.spyOn(process.stdout, "isTTY", "get").mockReturnValue(out);
    vi.spyOn(process.stderr, "isTTY", "get").mockReturnValue(err);
  };
  /** The files a running server leaves in its data folder for discovery. */
  const publish = () => {
    writeFileSync(join(dataDir, "environment-id"), workspaceId);
    writeFileSync(join(dataDir, "hattera-runtime.json"), JSON.stringify({ version: 1, nonce: workspaceId, pid: childPid, port, environmentId: workspaceId }));
    running = true;
  };
  const web = (...flags: string[]) => main(["web", "--port", String(port), "--data-dir", dataDir, ...flags]);
  const serverStarts = () => mocks.spawn.mock.calls.filter(([, args]) => (args as string[]).includes("serve"));

  beforeEach(() => {
    running = false; working = []; refusal = null; mints = 0; opened = []; stdout = []; stderr = [];
    for (const stream of [process.stdin, process.stdout, process.stderr]) {
      if (!("isTTY" in stream)) Object.defineProperty(stream, "isTTY", { value: false, configurable: true });
    }
    // The launcher's log folder goes with the test's own folder, and the
    // opener runs as on a desktop, whatever machine runs the test.
    for (const name of ["TMPDIR", "TEMP", "TMP", "OMB_DATA_DIR"]) vi.stubEnv(name, dataDir);
    vi.stubEnv("SSH_CONNECTION", ""); vi.stubEnv("SSH_TTY", ""); vi.stubEnv("DISPLAY", ":0");
    vi.spyOn(console, "log").mockImplementation((line: string) => { stdout.push(line); });
    vi.spyOn(console, "error").mockImplementation((line: string) => { stderr.push(line); });
    terminal(true);
    mocks.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = Object.assign(childProcess(), { unref: vi.fn() });
      if (args.includes("serve")) publish();
      else {
        const target = args.at(-1)!;
        opened.push({ target, page: existsSync(target) ? readFileSync(target, "utf8") : "" });
        queueMicrotask(() => child.emit("exit", 0, null));
      }
      return child;
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      if (!running) throw new Error("connection refused");
      const path = String(url).slice(plainUrl.length);
      if (path === "/api/health") return Response.json({ app: "openmausbot", pid: childPid });
      if (path === "/.well-known/openmausbot/environment") return Response.json({ environmentId: workspaceId });
      expect(path).toBe("/api/auth/browser-signin");
      mints++;
      if (refusal) return refusal;
      return working.length
        ? Response.json({ error: "server words", code: "widen_needs_person", workingBots: working, signIn: { servingTerminal: false, openCommand: true, port, ...NO_OTHER_WAY } }, { status: 409 })
        : Response.json({ credential, expiresAt: Date.now() + 60_000 });
    }));
  });

  const expectSignedIn = () => {
    expect(opened).toHaveLength(1);
    expect(opened[0]!.page).toContain(`location.replace(${JSON.stringify(signInUrl)})`);
    // Never on the opener's command line, which any process can list.
    expect(opened[0]!.target).not.toContain("omb_pair_");
  };

  it("opens a sign-in link on a fresh start", async () => {
    expect(await web()).toBe(0);
    expect(serverStarts()).toHaveLength(1);
    expectSignedIn();
    expect(stdout.join("\n")).toContain("signed in");
  });

  it("opens a sign-in link against a server that is already running", async () => {
    publish();
    expect(await web()).toBe(0);
    expect(serverStarts()).toHaveLength(0);
    expect(stdout[0]).toContain("is already running");
    expectSignedIn();
  });

  it("plain hattera ends signed in when hattera web is already running", async () => {
    publish();
    vi.spyOn(process.stdin, "isTTY", "get").mockReturnValue(true);
    expect(await main(["--port", String(port), "--data-dir", dataDir])).toBe(0);
    expect(serverStarts()).toHaveLength(0);
    expect(stdout[0]).toContain("already running");
    expectSignedIn();
  });

  it.each(["plain hattera", "hattera web"])("%s gets no link from a server that a first hattera or serve started, and is sent to its terminal", async (command) => {
    publish();
    // Service trust, the default without hattera web: refused though no bot works.
    refusal = Response.json({ code: "service_trust", error: "server words", signIn: { servingTerminal: true, openCommand: false, port, ...NO_OTHER_WAY } }, { status: 403 });
    vi.spyOn(process.stdin, "isTTY", "get").mockReturnValue(true);
    expect(await (command === "hattera web" ? web() : main(["--port", String(port), "--data-dir", dataDir]))).toBe(0);
    expect(opened.map(({ target }) => target)).toEqual([plainUrl]);
    expect(stdout.at(-1)).toBe("Opened Hattera without a new sign-in link: This server gives no sign-in link to a command run on this computer. To sign a browser in: press Enter in the terminal where Hattera runs.");
    expect(stdout.join("\n")).not.toContain("hattera open");
  });

  it("sends a hosted workspace's owner to the portal, never to a setup code or pairing", async () => {
    publish();
    refusal = Response.json({ code: "workspace_portal", error: "forbidden: on this shared server. Sign in through the workspace portal." }, { status: 403 });
    expect(await web()).toBe(0);
    expect(stdout.at(-1)).toContain("Sign in through the workspace portal.");
    expect(stdout.join("\n")).not.toMatch(/setup code|pair/i);
  });

  it("plain hattera says why it could not sign the browser in, and names no terminal the server lacks", async () => {
    publish();
    working = ["Pip"];
    vi.spyOn(process.stdin, "isTTY", "get").mockReturnValue(true);
    expect(await main(["--port", String(port), "--data-dir", dataDir])).toBe(0);
    expect(opened.map(({ target }) => target)).toEqual([plainUrl]);
    expect(stdout.at(-1)).toBe(`Opened Hattera without a new sign-in link: Pip is working. Run hattera open --port ${port} once no bot is working.`);
  });

  it("opens the plain address while a bot works, and says why and what to do", async () => {
    publish();
    working = ["Forge", "Atlas"];
    expect(await web()).toBe(0);
    expect(opened.map(({ target }) => target)).toEqual([plainUrl]);
    expect(stdout.at(-1)).toBe(`Opened Hattera without a new sign-in link: Forge and Atlas are working. Run hattera open --port ${port} once no bot is working.`);
    // Nobody has a terminal to press Enter in under hattera web.
    expect(stdout.join("\n")).not.toMatch(/press Enter/i);
  });

  it("gives the server's own reason when no bot is the cause, even while one works", async () => {
    publish();
    working = ["Pip"];
    refusal = Response.json({ code: "desktop_app", error: "The desktop app is already signed in on this computer." }, { status: 403 });
    expect(await web()).toBe(0);
    expect(opened.map(({ target }) => target)).toEqual([plainUrl]);
    expect(stdout.at(-1)).toBe("Opened Hattera without a new sign-in link: The desktop app is already signed in on this computer.");
  });

  it.each(["--cli-only", "--no-open"])("%s shows the link in the terminal and opens nothing", async (flag) => {
    publish();
    expect(await web(flag)).toBe(0);
    expect(opened).toEqual([]);
    expect(stdout).toContain(`sign in this browser:  ${signInUrl}`);
    expect(stdout.join("\n")).not.toMatch(/press Enter/i);
  });

  it("--cli-only says why there is no link while a bot works", async () => {
    publish();
    working = ["Pip"];
    expect(await web("--cli-only")).toBe(0);
    expect(opened).toEqual([]);
    expect(stdout.at(-1)).toBe(`No new sign-in link: Pip is working. Run hattera open --port ${port} once no bot is working.`);
  });

  it("--cli-only neither asks for nor prints a link when the output is not a terminal", async () => {
    publish();
    terminal(false);
    expect(await web("--cli-only")).toBe(0);
    expect(mints).toBe(0);
    expect(stdout.join("\n")).not.toContain("omb_pair_");
    expect(stdout.at(-1)).toContain("shown only in a terminal");
  });

  it.each([{ flags: [] }, { flags: ["--cli-only"] }])("--json keeps stdout one JSON object ($flags)", async ({ flags }) => {
    publish();
    terminal(false, true);
    expect(await web("--json", ...flags)).toBe(0);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0]!)).toMatchObject({ url: plainUrl, pid: childPid, reused: true });
    if (flags.length) expect(stderr).toContain(`sign in this browser:  ${signInUrl}`);
    else expectSignedIn();
  });
});
