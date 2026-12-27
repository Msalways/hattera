import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { McpOAuthStore } from "./mcp-oauth-store.ts";

const URL_A = "https://mcp.example.com/mcp";
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-oauth-store-"));
  file = join(dir, "mcp-oauth.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("McpOAuthStore", () => {
  it("writes an owner-only file and reads a record back", () => {
    const store = new McpOAuthStore(file);
    store.put("docs", { url: URL_A, state: "signed-in", clientId: "c1", tokens: { access: "at", refresh: "rt", expiresAt: 5 } });
    // Windows has no POSIX permission bits; stat reports 0o666 there.
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new McpOAuthStore(file).get("docs", URL_A)).toEqual({ url: URL_A, state: "signed-in", clientId: "c1", tokens: { access: "at", refresh: "rt", expiresAt: 5 } });
  });

  it("does not hand a record to a different URL", () => {
    const store = new McpOAuthStore(file);
    store.put("docs", { url: URL_A, state: "signed-in", tokens: { access: "at" } });
    expect(store.get("docs", "https://evil.example.com/mcp")).toBeUndefined();
  });

  it("deletes a record", () => {
    const store = new McpOAuthStore(file);
    store.put("docs", { url: URL_A, state: "needs-sign-in" });
    store.delete("docs");
    expect(store.get("docs", URL_A)).toBeUndefined();
  });

  it("reads a corrupt file as empty and leaves it until the next write", () => {
    writeFileSync(file, "{not json", { mode: 0o600 });
    const store = new McpOAuthStore(file);
    expect(store.get("docs", URL_A)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("{not json");
    store.put("docs", { url: URL_A, state: "needs-sign-in" });
    expect(store.get("docs", URL_A)?.state).toBe("needs-sign-in");
  });

  it("gives a sign-in one number for as long as it lasts, also one from before there were numbers", () => {
    const store = new McpOAuthStore(file);
    expect(store.signInNumber("docs", URL_A)).toBeUndefined();
    store.put("docs", { url: URL_A, state: "needs-sign-in" });
    expect(store.signInNumber("docs", URL_A)).toBeUndefined();
    store.put("docs", { url: URL_A, state: "signed-in", tokens: { access: "at" } });
    const number = store.signInNumber("docs", URL_A);
    expect(number).toMatch(/^[0-9a-f-]{36}$/);
    expect(new McpOAuthStore(file).signInNumber("docs", URL_A)).toBe(number);
    expect(store.signInNumber("docs", "https://other.example.com/mcp")).toBeUndefined();
  });

  it("keeps one salt, which a later write leaves in place", () => {
    const store = new McpOAuthStore(file);
    const salt = store.salt();
    store.put("docs", { url: URL_A, state: "needs-sign-in" });
    store.delete("docs");
    expect(new McpOAuthStore(file).salt()).toBe(salt);
    expect(new McpOAuthStore(join(dir, "another.json")).salt()).not.toBe(salt);
  });
});
