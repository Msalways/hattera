// Servers that share one registration, as Google's do. The real list holds only
// addresses on the internet, so here two local servers stand in for a group.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => ({ group: [] as string[], port: 0 }));
vi.mock("../shared/app-registrations.ts", async (original) => ({
  ...(await original<typeof import("../shared/app-registrations.ts")>()),
  shareRegistration: (one: string, other: string) => shared.group.includes(one) && shared.group.includes(other),
  mcpCallbackPort: () => shared.port,
}));

import { McpOAuthManager } from "./mcp-oauth.ts";
import type { McpOAuthClientConfig } from "./mcp-registry.ts";
import { type FakeHttpMcp, startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { type FakeOAuth, type FakeOAuthOptions, startFakeOAuth } from "./testing/fake-oauth-server.ts";

let dir: string;
let file: string;
let oauth: FakeOAuth;
let servers: FakeHttpMcp[];
let manager: McpOAuthManager;
let saved: Record<string, McpOAuthClientConfig | undefined>;
let mail: string;
let drive: string;

async function setup(options: FakeOAuthOptions = {}) {
  oauth = await startFakeOAuth({ noRegistration: true, preRegistered: { mine: null, other: null }, ...options });
  servers = await Promise.all([1, 2].map(() => startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge })));
  [mail, drive] = servers.map(({ url }) => url) as [string, string];
  shared.group = [mail, drive];
  manager = new McpOAuthManager({ file, clients: (name) => saved[name] });
}
async function signIn(name: string, url: string): Promise<string> {
  const { authorizationUrl, flowId } = await manager.start(name, url);
  await fetch(authorizationUrl!);
  await vi.waitFor(() => expect(manager.status(name, flowId)?.phase).toBe("succeeded"));
  return `Bearer ${await manager.accessToken(name, url)}`;
}
/** Cancels a sign-in while its code is being exchanged. */
async function cancelLate(name: string, url: string) {
  const { authorizationUrl } = await manager.start(name, url);
  const browser = fetch(authorizationUrl!);
  await new Promise((resolve) => setTimeout(resolve, 50));
  manager.cancel(name);
  await browser;
  await new Promise((resolve) => setTimeout(resolve, 50));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-oauth-shared-"));
  file = join(dir, "mcp-oauth.json");
  saved = { mail: { clientId: "mine" }, drive: { clientId: "mine" } };
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  shared.port = (probe.address() as AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
});
afterEach(async () => {
  manager.dispose();
  await Promise.all([...servers.map((server) => server.close()), oauth.close()]);
  rmSync(dir, { recursive: true, force: true });
});

it("ends the access at the provider only with the last app that uses the registration", async () => {
  await setup();
  await signIn("mail", mail);
  const other = await signIn("drive", drive);
  await manager.signOut("mail", mail);
  expect(manager.authState("mail", mail)).toBe("none");
  expect(oauth.counts.revoke).toBe(0);
  expect(oauth.isValid(other)).toBe(true);
  await manager.signOut("drive", drive);
  expect(oauth.counts.revoke).toBe(1);
});

it("ends it when the other app signed in with another registration", async () => {
  await setup();
  saved.drive = { clientId: "other" };
  await signIn("mail", mail);
  await signIn("drive", drive);
  await manager.signOut("mail", mail);
  expect(oauth.counts.revoke).toBe(1);
});

it("ends it when the other app is not among the servers any more", async () => {
  await setup();
  await signIn("mail", mail);
  await signIn("drive", drive);
  saved.drive = undefined;
  await manager.signOut("mail", mail);
  expect(oauth.counts.revoke).toBe(1);
});

it("hands back the tokens of a cancelled sign-in only when nobody uses the registration", async () => {
  await setup({ tokenDelayMs: 120 });
  await cancelLate("mail", mail);
  expect(oauth.counts.revoke).toBe(1);
  await signIn("drive", drive);
  await cancelLate("mail", mail);
  // also not when the app itself is still signed in from before
  await cancelLate("drive", drive);
  expect(oauth.counts.revoke).toBe(1);
  expect(manager.authState("drive", drive)).toBe("signed-in");
});

it("ends nothing while the saved sign-ins cannot be read", async () => {
  await setup({ beforeToken: async () => { rmSync(file, { force: true }); mkdirSync(file); } });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { authorizationUrl, flowId } = await manager.start("mail", mail);
  await fetch(authorizationUrl!);
  await vi.waitFor(() => expect(manager.status("mail", flowId)?.phase).toBe("failed"));
  expect(oauth.counts.revoke).toBe(0);
});

it("lets a new sign-in take the port from one that only waits", async () => {
  await setup();
  const waiting = await manager.start("mail", mail);
  await signIn("drive", drive);
  expect(manager.status("mail", waiting.flowId)).toMatchObject({ phase: "cancelled", message: "Another sign-in was started in its place. Start again." });
});

it("leaves another person's sign-in and one that is being completed alone", async () => {
  await setup({ tokenDelayMs: 200 });
  const waiting = await manager.start("mail", mail, null, "alice");
  await expect(manager.start("drive", drive, null, "bob")).rejects.toMatchObject({ status: 409 });
  expect(manager.status("mail", waiting.flowId, "alice")?.phase).toBe("waiting");
  const browser = fetch(waiting.authorizationUrl!);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await expect(manager.start("drive", drive, null, "alice")).rejects.toMatchObject({ status: 409 });
  await browser;
  expect(manager.authState("mail", mail)).toBe("signed-in");
  await signIn("drive", drive);
});

it("still says so when another program holds the port", async () => {
  await setup();
  const program = createServer();
  await new Promise<void>((resolve) => program.listen(shared.port, "127.0.0.1", resolve));
  await expect(manager.start("mail", mail)).rejects.toMatchObject({ code: "port-busy" });
  await new Promise((resolve) => program.close(resolve));
});
