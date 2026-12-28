import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { childEnv, CONFIGURED_SERVER, CONTAINER_CLIENT, DESKTOP_SESSION, DIRECT, NETWORK, NPM_SETTINGS, PROJECT_COMMAND, TOOL_HOMES, TOOL_SETTINGS } from "./child-env.ts";
import { PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV } from "./config.ts";
import { terminalEnv } from "./terminal/env.ts";
import { plantSecrets } from "./testing/planted-env.ts";

const account = { username: "owner", homedir: "/Users/owner", shell: "/bin/zsh" };

describe("childEnv", () => {
  let planted: ReturnType<typeof plantSecrets> | null = null;
  afterEach(() => { planted?.restore(); planted = null; });

  it("is the terminal's allow-list, and only that", () => {
    const source = { PATH: "/opt/homebrew/bin", HOME: "/data", TZ: "UTC", HTTPS_PROXY: "http://user:pass@proxy", GITHUB_TOKEN: "t" };
    expect(childEnv({ source, platform: "darwin", account })).toEqual(terminalEnv(source, "darwin", account));
  });

  it("adds the names a caller passes, whole names only, and what it sets", () => {
    const source = { PATH: "/opt/homebrew/bin", HOME: "/data", PATH_EXTRA: "x", DOCKER_HOST: "ssh://vps" };
    const env = childEnv({ source, platform: "linux", account, pass: [...DIRECT, "DOCKER_HOST", "NOT_SET"], set: { MINE: "1", TERM: undefined } });
    expect(env).toMatchObject({ PATH: "/opt/homebrew/bin", HOME: "/data", DOCKER_HOST: "ssh://vps", MINE: "1" });
    for (const name of ["PATH_EXTRA", "NOT_SET", "TERM"]) expect(env).not.toHaveProperty(name);
  });

  it("gives a Windows child one PATH, whatever the case of the name", () => {
    const env = childEnv({ source: { Path: "C:\\tools", SystemRoot: "C:\\Windows" }, platform: "win32", account, pass: DIRECT, set: { path: "C:\\mine" } });
    expect(Object.entries(env).filter(([name]) => name.toUpperCase() === "PATH")).toEqual([["path", "C:\\mine"]]);
  });

  it("gives a Windows child each name once, as its list spells it first, however the source spells it", () => {
    const lists = [...DIRECT, ...DESKTOP_SESSION, ...CONTAINER_CLIENT, ...NETWORK, ...NPM_SETTINGS, ...TOOL_HOMES, ...TOOL_SETTINGS];
    const first = new Map<string, string>();
    for (const name of lists) if (!first.has(name.toUpperCase())) first.set(name.toUpperCase(), name);
    for (const spell of [(name: string) => name, (name: string) => name.toLowerCase(), (name: string) => name.toUpperCase()]) {
      const source = Object.fromEntries([...first.values()].map((name) => [spell(name), `value of ${name}`]));
      const given = Object.entries(childEnv({ source, platform: "win32", account, pass: lists })).filter(([, value]) => value?.startsWith("value of"));
      expect(given.sort()).toEqual([...first.values()].map((name) => [name, `value of ${name}`]).sort());
    }
  });

  it("takes what was set over a copy of a Windows environment, not what the copy held", () => {
    const source = { Path: "C:\\old", https_proxy: "http://old", PATH: "C:\\new", HTTPS_PROXY: "http://new" };
    const env = childEnv({ source, platform: "win32", account, pass: [...DIRECT, ...NETWORK] });
    expect(env).toMatchObject({ PATH: "C:\\new", HTTPS_PROXY: "http://new" });
    expect(Object.keys(env).filter((name) => /^(path|https_proxy)$/i.test(name))).toHaveLength(2);
  });

  it("keeps names that differ only in case apart where the system does", () => {
    const source = { HTTPS_PROXY: "http://upper", https_proxy: "http://lower", Path: "/not/the/path" };
    const env = childEnv({ source, platform: "linux", account, pass: [...DIRECT, ...NETWORK] });
    expect(env).toMatchObject({ HTTPS_PROXY: "http://upper", https_proxy: "http://lower" });
    expect(env.PATH).toBe(terminalEnv(source, "linux", account).PATH);
    expect(env).not.toHaveProperty("Path");
  });

  it("passes on no name that is known to hold a credential", () => {
    const known = new Set<string>([...WORKSPACE_CREDENTIAL_ENV, ...PROVIDER_CREDENTIAL_ENV]);
    expect([...DIRECT, ...DESKTOP_SESSION, ...CONTAINER_CLIENT, ...NETWORK, ...NPM_SETTINGS, ...PROJECT_COMMAND, ...CONFIGURED_SERVER].filter((name) => known.has(name) || /KEY|TOKEN|SECRET|PASS/.test(name)))
      // The path of podman's key file, not a key.
      .toEqual(["CONTAINER_SSHKEY"]);
  });

  it("passes the way to the internet on only when it is asked for", () => {
    const source = Object.fromEntries([...NETWORK, ...NPM_SETTINGS, "NPM_TOKEN", "npm_config__authToken"].map((name) => [name, `value of ${name}`]));
    const given = (pass: readonly string[]) => Object.values(childEnv({ source, platform: "linux", account, pass })).filter((value) => value?.startsWith("value of"));
    expect(given([...DIRECT, ...DESKTOP_SESSION, ...CONTAINER_CLIENT, ...TOOL_HOMES, ...TOOL_SETTINGS])).toEqual([]);
    expect(given([...NETWORK, ...NPM_SETTINGS])).toHaveLength(NETWORK.length + NPM_SETTINGS.length);
  });

  it("lets a Node program reach the internet through the owner's proxy, as the cloudflared download must", async () => {
    // A stand-in proxy that only notes who was asked for; nothing leaves this computer.
    const asked: string[] = [];
    const proxy = createServer().on("connect", (request, socket) => { asked.push(request.url ?? ""); socket.end("HTTP/1.1 503 No\r\n\r\n"); });
    await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
    try {
      const { port } = proxy.address() as AddressInfo;
      const source = { ...process.env, HTTPS_PROXY: `http://127.0.0.1:${port}`, NODE_USE_ENV_PROXY: "1" };
      const run = (pass: readonly string[]) => new Promise<void>((done) => {
        execFile(process.execPath, ["-e", "fetch('https://download.invalid/').catch(() => {})"], { env: childEnv({ source, pass }), timeout: 10_000 }, () => done());
      });
      await run([...DIRECT, ...NETWORK]);
      expect(asked).toEqual(["download.invalid:443"]);
      await run([...DIRECT, ...NETWORK].filter((name) => name !== "NODE_USE_ENV_PROXY"));
      expect(asked).toHaveLength(1);
    } finally {
      proxy.close();
    }
  });

  it("gives a real child none of the planted secrets", () => {
    planted = plantSecrets();
    const print = ["-e", "process.stdout.write(JSON.stringify(process.env))"];
    // The planting is real: a child of this process's own environment has all.
    expect(planted.leaked(execFileSync(process.execPath, print, { env: process.env, encoding: "utf8" }))).toEqual(planted.names);
    expect(planted.leaked(execFileSync(process.execPath, print, { env: childEnv({ pass: DIRECT }), encoding: "utf8" }))).toEqual([]);
  });
});
