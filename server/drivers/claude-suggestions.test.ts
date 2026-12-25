import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scopeCovers, suggestedAllows } from "./claude-suggestions.ts";

const rules = (...list: unknown[]) => ({ type: "addRules", behavior: "allow", destination: "session", rules: list });
const bash = (command: string) => ({ tool: "Bash", input: { command } });
const scopes = (suggestion: unknown, asked: { tool: string; input: Record<string, unknown> }) =>
  suggestedAllows([suggestion], asked).map((choice) => choice.scope);

describe("which suggestions a card can offer", () => {
  it("names a tool, a command prefix in both spellings, a site and a folder's edits", () => {
    expect(scopes(rules({ toolName: "mcp__docs__search" }), { tool: "mcp__docs__search", input: {} })).toEqual([{ kind: "tool", tool: "mcp__docs__search" }]);
    for (const ruleContent of ["npm test:*", "npm test *"]) {
      expect(scopes(rules({ toolName: "Bash", ruleContent }), bash("npm test cart"))).toEqual([{ kind: "command-prefix", prefix: "npm test" }]);
    }
    expect(scopes(rules({ toolName: "WebFetch", ruleContent: "domain:example.com" }), { tool: "WebFetch", input: { url: "https://example.com/a" } }))
      .toEqual([{ kind: "site", host: "example.com" }]);
    expect(scopes(rules({ toolName: "Edit", ruleContent: "//work/**" }), { tool: "Edit", input: { file_path: "/work/a.ts" } }))
      .toEqual([{ kind: "folder-edits", folder: "/work", visibleOnly: true }]);
  });

  it.each(["session", "localSettings", "projectSettings", "userSettings", "cliArg"])("offers the scope for this conversation only, whatever the destination (%s)", (destination) => {
    expect(suggestedAllows([{ ...rules({ toolName: "Bash", ruleContent: "npm test:*" }), destination }], bash("npm test")))
      .toEqual([{ id: expect.any(String), scope: { kind: "command-prefix", prefix: "npm test" }, lasts: "conversation" }]);
  });

  it.each(["session", "localSettings"])("never offers a mode change or more folders (%s)", (destination) => {
    const edit = { tool: "Edit", input: { file_path: "/work/a.ts" } };
    for (const mode of ["acceptEdits", "auto", "bypassPermissions"]) expect(scopes({ type: "setMode", mode, destination }, edit), mode).toEqual([]);
    expect(scopes({ type: "addDirectories", directories: ["/work"], destination }, edit)).toEqual([]);
  });

  it("offers nothing it cannot put into words, or that would not cover the action asked about", () => {
    expect(scopes({ ...rules({ toolName: "Bash" }), type: "replaceRules" }, bash("ls"))).toEqual([]);
    expect(scopes({ ...rules({ toolName: "Bash" }), behavior: "deny" }, bash("ls"))).toEqual([]);
    for (const ruleContent of ["/src/**", "~/**", "//work/*.ts", "///**"]) {
      expect(scopes(rules({ toolName: "Edit", ruleContent }), { tool: "Edit", input: { file_path: "/src/a.ts" } }), ruleContent).toEqual([]);
    }
    expect(scopes(rules({ toolName: "Read", ruleContent: "//etc/**" }), { tool: "Read", input: { file_path: "/etc/hosts" } })).toEqual([]);
    expect(scopes(rules({ toolName: "Bash", ruleContent: "git * main" }), bash("git push main"))).toEqual([]);
    expect(scopes(rules({ toolName: "Bash", ruleContent: "cd:*" }), bash("cd x && rm -rf y"))).toEqual([]);
    expect(suggestedAllows("everything", bash("ls"))).toEqual([]);
  });
});

describe("what a scope covers", () => {
  const prefix = { kind: "command-prefix" as const, prefix: "npm test" };
  it("covers a command that starts with the words, and nothing joined to it", () => {
    for (const command of ["npm test", "npm test cart --watch=false"]) expect(scopeCovers(prefix, bash(command)), command).toBe(true);
    for (const command of ["npm testify", "npm install", "npm test && rm -rf .", "npm test; id", "npm test | sh", "npm test > x", "npm test $(id)", "npm test `id`", "npm test\nid"]) {
      expect(scopeCovers(prefix, bash(command)), command).toBe(false);
    }
  });

  it("covers a tool and no other, and never leaves the sandbox", () => {
    const scope = { kind: "tool" as const, tool: "Bash" };
    expect(scopeCovers(scope, bash("anything"))).toBe(true);
    expect(scopeCovers(scope, { tool: "Write", input: {} })).toBe(false);
    expect(scopeCovers(scope, { tool: "Bash", input: { command: "ls", dangerouslyDisableSandbox: true } })).toBe(false);
  });

  describe("file edits in a folder", () => {
    let root = "";
    beforeAll(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "omb-suggest-")));
      mkdirSync(join(root, "work", "src"), { recursive: true });
      mkdirSync(join(root, "outside"));
      symlinkSync(join(root, "outside"), join(root, "work", "link"));
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const edits = (file_path: string, tool = "Write") =>
      scopeCovers({ kind: "folder-edits", folder: join(root, "work"), visibleOnly: true }, { tool, input: { file_path } });

    it("covers a file inside it, new or not", () => {
      expect(edits(join(root, "work", "src", "new", "a.ts"))).toBe(true);
      expect(edits("src/a.ts", "Edit")).toBe(true);
    });
    it("covers nothing outside it, behind a link out of it, hidden, or not an edit", () => {
      for (const path of [join(root, "outside", "a"), "../outside/a", "link/a", ".git/hooks/pre-commit", "src/.env"]) expect(edits(path), path).toBe(false);
      expect(edits("src/a.ts", "Read")).toBe(false);
    });
  });
});
