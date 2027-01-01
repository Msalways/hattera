import { describe, expect, it } from "vitest";

import { appSignInClient, GITHUB_MCP_URL, plainAddress } from "./app-sign-in.ts";

const clients = [
  { url: "https://mcp.example.com/mcp/", clientId: "known", scopes: ["read"], device: true as const },
  { url: "https://later.example.com/mcp", clientId: "", scopes: [] },
];

describe("the apps Hattera is registered with", () => {
  it("finds a registration by address, with or without the last slash, and only for that address", () => {
    const known = { clientId: "known", scopes: ["read"], device: true };
    expect(appSignInClient("https://mcp.example.com/mcp", clients)).toEqual(known);
    expect(appSignInClient("https://mcp.example.com/mcp/", clients)).toEqual(known);
    for (const other of ["https://mcp.example.com/", "https://mcp.example.com.evil.test/mcp", "http://mcp.example.com/mcp", "https://mcp.example.com/mcp?x=1", "https://me@mcp.example.com/mcp", "no address"]) {
      expect(appSignInClient(other, clients), other).toBeUndefined();
    }
  });

  it("knows nothing of an app Hattera is not registered with yet", () => {
    expect(appSignInClient("https://later.example.com/mcp", clients)).toBeUndefined();
  });

  it("keeps GitHub's address in one form", () => {
    expect(plainAddress(GITHUB_MCP_URL)).toBe("https://api.githubcopilot.com/mcp");
  });
});
