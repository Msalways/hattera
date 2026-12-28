import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { McpOAuthStore, UnreadableSignIns } from "./mcp-oauth-store.ts";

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

  it("changes nothing in a file it cannot read, and hands out nothing from it", () => {
    for (const broken of ["{not json", "", "[]", '{"servers":[]}', '{"servers":{},"salt":7}']) {
      writeFileSync(file, broken);
      const store = new McpOAuthStore(file);
      expect(store.get("docs", URL_A)).toBeUndefined();
      expect(store.holdsTokens("docs")).toBe(false);
      for (const change of [() => store.salt(), () => store.signInNumber("docs", URL_A), () => store.put("docs", { url: URL_A, state: "needs-sign-in" }), () => store.delete("docs")]) expect(change, broken).toThrow(UnreadableSignIns);
      expect(readFileSync(file, "utf8")).toBe(broken);
    }
    // Something else than a missing file.
    rmSync(file);
    mkdirSync(file);
    expect(() => new McpOAuthStore(file).salt()).toThrow(UnreadableSignIns);
  });

  it("sets a damaged file aside for a new sign-in, and only for that", () => {
    const record = { url: URL_A, state: "signed-in" as const, tokens: { access: "at" } };
    for (const broken of ["{not json", "", "[]", '{"servers":{},"salt":7}']) {
      rmSync(file, { force: true });
      writeFileSync(file, broken, { mode: 0o644 });
      const store = new McpOAuthStore(file);
      expect(store.signIn("docs", record), broken).toBe(true);
      expect(store.get("docs", URL_A)).toEqual(record);
      const aside = readdirSync(dir).filter((name) => name !== "mcp-oauth.json");
      expect(aside).toEqual([expect.stringMatching(/^mcp-oauth\.json\.damaged-\d{4}-\d\d-\d\dT[\d-]+Z$/)]);
      expect(readFileSync(join(dir, aside[0]!), "utf8")).toBe(broken);
      if (process.platform !== "win32") expect(statSync(join(dir, aside[0]!)).mode & 0o777).toBe(0o600);
      // The next one finds a file that is in order.
      expect(store.signIn("desk", record)).toBe(false);
      expect(store.get("docs", URL_A)).toEqual(record);
      rmSync(join(dir, aside[0]!));
    }
    // It may only be out of reach, so it stays where it is.
    rmSync(file);
    mkdirSync(file);
    expect(() => new McpOAuthStore(file).signIn("docs", record)).toThrow(UnreadableSignIns);
    expect(readdirSync(dir)).toEqual(["mcp-oauth.json"]);
  });

  it("loses one record it does not know, and keeps it as it was", () => {
    const later = { url: URL_A, state: "asleep", more: { a: 1 } };
    const docs = { url: URL_A, state: "signed-in", tokens: { access: "at" }, note: "from a later version" };
    writeFileSync(file, JSON.stringify({ servers: { later, docs, odd: 7 }, extra: true }));
    const store = new McpOAuthStore(file);
    expect(store.get("later", URL_A)).toBeUndefined();
    expect(store.get("docs", URL_A)?.tokens?.access).toBe("at");
    expect(() => store.signInNumber("later", URL_A)).toThrow(UnreadableSignIns);
    const salt = store.salt();
    store.put("other", { url: URL_A, state: "needs-sign-in" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ servers: { later, docs, odd: 7, other: { url: URL_A, state: "needs-sign-in" } }, extra: true, salt });
    store.put("later", { url: URL_A, state: "needs-sign-in" });
    expect(store.get("later", URL_A)?.state).toBe("needs-sign-in");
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
