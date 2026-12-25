// The refusal's own denial is also sent over real HTTP here, by a plain
// listener in this process (not a Hattera server).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import type { SignInWays } from "../shared/browser-sign-in.ts";
import { authDenialBody, resolveRequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";
import { browserSignInRefused, serviceTrustHelp } from "./sign-in-help.ts";

const none = { servingTerminal: false, openCommand: false, port: 9321, setupCode: "none", accountSignIn: false, pairingCode: false } as const;

it("names each way to sign in only when the server has it", () => {
  const end = (ways: Partial<SignInWays>) => serviceTrustHelp(9321, { ...none, ...ways }).split("To sign a browser in: ")[1];
  expect(end({})).toBeUndefined();
  expect(end({ servingTerminal: null })).toBeUndefined();
  expect(serviceTrustHelp(9321, null)).not.toContain("To sign a browser in");
  expect(end({ servingTerminal: true })).toBe("press Enter in the terminal where Hattera runs.");
  expect(end({ setupCode: "open" })).toBe("enter the one-time setup code from the server's log at http://127.0.0.1:9321/pair.");
  expect(end({ setupCode: "restart" })).toMatch(/^restart the server, then enter/);
  expect(end({ accountSignIn: true })).toMatch(/^sign in with your account at/);
  expect(end({ pairingCode: true })).toMatch(/^make a pairing code in a browser that is already signed in/);
});

it("words a working bot's refusal from its facts, and leaves every other refusal to the server's words", () => {
  const working = (signIn: unknown) => browserSignInRefused(9321, { code: "widen_needs_person", workingBots: ["Forge", "Atlas"], signIn, error: "server words" })?.message;
  expect(working({ ...none, servingTerminal: true, openCommand: true })).toBe("Forge and Atlas are working. Press Enter in the terminal where Hattera runs, or run hattera open --port 9321 once no bot is working.");
  expect(working({ ...none, servingTerminal: null, openCommand: true })).toBe("Forge and Atlas are working. Run hattera open --port 9321 once no bot is working.");
  expect(working(undefined)).toBe("Forge and Atlas are working. Try again once no bot is working.");
  expect(browserSignInRefused(9321, { code: "workspace_portal", error: "forbidden: on this shared server" })).toBeNull();
  expect(browserSignInRefused(9321, { error: "forbidden: on this shared server" })).toBeNull();
});

it("carries a service-trust refusal over real HTTP, with its code and the ways to sign in", async () => {
  const sessions = new SessionRegistry({ file: join(mkdtempSync(join(tmpdir(), "omb-service-trust-")), "sessions.json") });
  let signIn: SignInWays = none;
  const listener = createServer((req, res) => {
    const gate = resolveRequestAuth(req, { sessions, cookieName: "session", streamPath: "/api/events", url: new URL(req.url!, "http://x"), loopbackTrust: "service" });
    res.writeHead(gate.auth ? 200 : gate.status, { "content-type": "application/json" });
    res.end(JSON.stringify(gate.auth ? {} : authDenialBody(gate, null, signIn)));
  });
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  try {
    const { port } = listener.address() as AddressInfo;
    signIn = { ...none, servingTerminal: true, port, setupCode: "open" };
    const answer = await fetch(`http://127.0.0.1:${port}/api/auth/browser-signin`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(answer.status).toBe(403);
    expect(browserSignInRefused(port, await answer.json())).toMatchObject({
      code: "service_trust", signIn,
      message: `This server gives no sign-in link to a command run on this computer. To sign a browser in: press Enter in the terminal where Hattera runs; or enter the one-time setup code from the server's log at http://127.0.0.1:${port}/pair.`,
    });
  } finally {
    await new Promise((done) => listener.close(done));
    sessions.close();
  }
});
