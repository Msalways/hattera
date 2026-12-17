// GET /api/command-allowlist (ui-plan 3.9): every bot's saved commands for
// the owner or an admin, refused to anyone else, and read only.
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createCommandAllowlistRoutes } from "./command-allowlist.ts";
import { PASS } from "./table.ts";

const rule = { id: "4f1c0d1e-2b3a-4c5d-8e6f-7a8b9c0d1e2f", botId: "pepper", command: "pnpm test", cwd: "/work/app", providerInstanceId: "engine-a" };

async function call(path: string, method: string, admin: boolean, readable = true) {
  const answers: Array<{ status: number; body: unknown }> = [];
  const routes = createCommandAllowlistRoutes({ all: () => [rule], readable: () => readable, canManage: () => admin });
  const res = { setHeader: () => undefined } as unknown as ServerResponse;
  const result = await routes({
    req: {} as IncomingMessage, res, url: new URL(`http://localhost${path}`), path, method,
    auth: { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth,
    json: ((_res: ServerResponse, status: number, body: unknown) => { answers.push({ status, body }); }) as never,
    readBody: (async () => undefined) as never,
  });
  return { result, answer: answers[0] };
}

describe("every bot's saved commands", () => {
  it("answers the owner or an admin with each rule and its bot", async () => {
    expect((await call("/api/command-allowlist", "GET", true)).answer).toEqual({ status: 200, body: { rules: [rule], readable: true } });
    expect((await call("/api/command-allowlist", "GET", true, false)).answer?.body).toMatchObject({ readable: false });
  });

  it("refuses anyone else, refuses writes, and leaves other paths alone", async () => {
    expect((await call("/api/command-allowlist", "GET", false)).answer?.status).toBe(403);
    expect((await call("/api/command-allowlist", "POST", true)).answer?.status).toBe(405);
    expect((await call("/api/bots/pepper/command-allowlist", "GET", true)).result).toBe(PASS);
    // a paired client session never reaches it: the auth gate asks for admin
    expect(requiredScope("GET", "/api/command-allowlist")).toBe("admin");
  });
});
