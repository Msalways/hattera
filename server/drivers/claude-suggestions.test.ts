import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { folderOfEditRule, widerAllows } from "./claude-suggestions.ts";

// a folder yes is about a real folder: one that is not there covers nothing
const WORK = realpathSync(mkdtempSync(join(tmpdir(), "omb-widen-")));
afterAll(() => rmSync(WORK, { recursive: true, force: true }));
/** An absolute folder as the CLI's rules write it: "/" and, on Windows, "/c/". */
const inRule = (folder: string) => folder.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");

const rules = (...list: unknown[]) => ({ type: "addRules", behavior: "allow", destination: "session", rules: list });
const bash = (command: string) => ({ tool: "Bash", input: { command } });
const scopes = (suggestion: unknown, asked: { tool: string; input: Record<string, unknown> }) =>
  widerAllows([suggestion], asked, undefined).map((choice) => choice.scope);

describe("which suggestions a card can offer", () => {
  it("names a tool, a command prefix in both spellings, a site and a folder's edits", () => {
    expect(scopes(rules({ toolName: "mcp__docs__search" }), { tool: "mcp__docs__search", input: {} })).toEqual([{ kind: "tool", tool: "mcp__docs__search" }]);
    for (const ruleContent of ["npm test:*", "npm test *"]) {
      expect(scopes(rules({ toolName: "Bash", ruleContent }), bash("npm test cart"))).toEqual([{ kind: "command-prefix", prefix: "npm test" }]);
    }
    expect(scopes(rules({ toolName: "WebFetch", ruleContent: "domain:example.com" }), { tool: "WebFetch", input: { url: "https://example.com/a" } }))
      .toEqual([{ kind: "site", host: "example.com" }]);
    expect(scopes(rules({ toolName: "Edit", ruleContent: `/${inRule(WORK)}/**` }), { tool: "Edit", input: { file_path: join(WORK, "a.ts") } }))
      .toEqual([{ kind: "folder-edits", folder: WORK, visibleOnly: true }]);
  });

  it.each(["session", "localSettings", "projectSettings", "userSettings", "cliArg"])("offers the scope for this conversation only, whatever the destination (%s)", (destination) => {
    expect(widerAllows([{ ...rules({ toolName: "Bash", ruleContent: "npm test:*" }), destination }], bash("npm test"), undefined))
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
    expect(widerAllows("everything", bash("ls"), undefined)).toEqual([]);
  });
});

describe("the folder an edit rule names", () => {
  it("is a drive path on Windows, whatever the case of the drive", () => {
    expect(folderOfEditRule("//c/Users/RUNNER~1/my work/**", "win32")).toBe("C:\\Users\\RUNNER~1\\my work");
    expect(folderOfEditRule("//D/src/**", "win32")).toBe("D:\\src");
  });
  it("is the path itself elsewhere", () => {
    expect(folderOfEditRule("//c/work/**", "linux")).toBe("/c/work");
    expect(folderOfEditRule("//Users/me/work/**", "darwin")).toBe("/Users/me/work");
  });
  it("is nothing for a whole drive, a path on no drive, or one that depends on where the rule is saved", () => {
    for (const content of ["//c/**", "//work/src/**", "///server/share/**", "/C:\\work/**", "/c/work/**", "~/work/**", "//c/work/*.ts"]) {
      expect(folderOfEditRule(content, "win32"), content).toBeNull();
    }
  });
});

describe("a rule whose folder is not written plainly", () => {
  it("names no folder, on any system", () => {
    for (const folder of ["c/work/..", "c/..", "c/work/../..", "c/./work", "c/.", "./work", "../work", "c//work", "/c/work", "c/wo\\ rk"]) {
      for (const platform of ["win32", "linux", "darwin"] as const) expect(folderOfEditRule(`//${folder}/**`, platform), `${platform} ${folder}`).toBeNull();
    }
  });
  it("names none on Windows with a dot or a space at the end of a name", () => {
    for (const folder of ["c/...", "c/work.", "c/work ", "c/.. /work", "c/ ", "c/work./src"]) expect(folderOfEditRule(`//${folder}/**`, "win32"), folder).toBeNull();
    expect(folderOfEditRule("//c/.config/my.app/**", "win32")).toBe("C:\\.config\\my.app");
  });
});

describe("the choice that needs no suggestion", () => {
  const choices = (tool: string, input: Record<string, unknown>) => widerAllows(undefined, { tool, input }, WORK).map((choice) => choice.scope);
  it("offers every edit in the working folder, on the four edit tools only", () => {
    const folder = [{ kind: "folder-edits", folder: WORK, visibleOnly: true }];
    for (const tool of ["Edit", "MultiEdit", "Write"]) expect(choices(tool, { file_path: join(WORK, "src/a.ts") }), tool).toEqual(folder);
    expect(choices("NotebookEdit", { notebook_path: join(WORK, "a.ipynb") })).toEqual(folder);
    expect(choices("Read", { file_path: join(WORK, "src/a.ts") })).toEqual([]);
    expect(choices("Bash", { command: "touch a" })).toEqual([]);
  });
  it("does not offer it for a file outside the folder or a hidden one", () => {
    for (const file_path of ["/etc/hosts", "../a", join(WORK, ".env"), join(WORK, ".git/config")]) expect(choices("Edit", { file_path }), file_path).toEqual([]);
  });
});
