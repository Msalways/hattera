import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { findSetup, folderOfName, ITEMS_MAX, TEXT_MAX } from "./find.ts";
import type { FoundItem, FoundSetup } from "./found.ts";
import { TOOL_PLACES } from "./tools.ts";

const posix = process.platform !== "win32";

function computer(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "bring-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const find = (root: string, projects: string[] = []) => findSetup({ env: {}, home: root, projects: projects.map((path) => join(root, path)) });
const all = (setup: FoundSetup) => setup.tools.flatMap((tool) => tool.items);
const brief = (items: FoundItem[]) => items.map((item) => `${item.tool} ${item.kind} ${item.scope.kind === "project" ? "project" : "everywhere"} ${item.name}: ${item.text.split("\n")[0]}`).sort();
const skill = (name: string, body = "Do it.", more = "") => `---\nname: ${name}\ndescription: How to ${name}\n${more}---\n${body}\n`;

describe("finding what a person has in their agent tools", () => {
  it("reads every tool's global places into one shape", async () => {
    const root = computer({
      ".claude/CLAUDE.md": "Answer in short sentences.", ".claude/rules/tests.md": "---\npaths: [\"**/*.test.ts\"]\n---\nOne case per test.",
      ".claude/skills/release/SKILL.md": skill("release"), ".claude/commands/git/sync.md": "Sync the branch.", ".claude/agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews\n---\nRead the diff.",
      ".claude.json": JSON.stringify({ mcpServers: { calendar: { env: { TOKEN: "never-read-this" } } } }),
      ".codex/AGENTS.md": "Use tabs.", ".codex/prompts/plan.md": "Make a plan.", ".codex/skills/trip/SKILL.md": skill("trip"), ".codex/skills/.system/builtin/SKILL.md": skill("builtin"),
      ".codex/config.toml": "model = \"x\"\n[mcp_servers.notes]\ncommand = \"notes\"\n[mcp_servers.notes.env]\nKEY = \"never-read-this\"\n",
      ".gemini/GEMINI.md": "Metric units.", ".gemini/commands/mail/reply.toml": "description = \"Reply\"\nprompt = \"\"\"\nWrite a kind reply.\n\"\"\"\n",
      ".cursor/rules/style.mdc": "---\ndescription: Style\nglobs: src/**,lib/**\nalwaysApply: false\n---\nNo default exports.",
      ".copilot/copilot-instructions.md": "Comment in English.", ".config/opencode/AGENTS.md": "Small commits.", ".config/opencode/command/lint.md": "Run the linter.",
      ".codeium/windsurf/memories/global_rules.md": "Ask before deleting.", ".agents/skills/recipe/SKILL.md": skill("recipe"),
    });
    const setup = await find(root);
    expect(brief(all(setup))).toEqual([
      "claude-code agent everywhere reviewer: Read the diff.", "claude-code command everywhere git/sync: Sync the branch.", "claude-code connection everywhere calendar: ",
      "claude-code instructions everywhere CLAUDE.md: Answer in short sentences.", "claude-code instructions everywhere tests: One case per test.", "claude-code skill everywhere release: Do it.",
      "codex command everywhere plan: Make a plan.", "codex connection everywhere notes: ", "codex instructions everywhere AGENTS.md: Use tabs.", "codex skill everywhere trip: Do it.",
      "copilot instructions everywhere copilot-instructions.md: Comment in English.", "cursor instructions everywhere style: No default exports.",
      "gemini-cli command everywhere mail/reply: Write a kind reply.", "gemini-cli instructions everywhere GEMINI.md: Metric units.",
      "opencode command everywhere lint: Run the linter.", "opencode instructions everywhere AGENTS.md: Small commits.",
      "shared skill everywhere recipe: Do it.", "windsurf instructions everywhere global_rules.md: Ask before deleting.",
    ]);
    expect(JSON.stringify(setup)).not.toContain("never-read-this");
    expect(all(setup).find((item) => item.name === "style")?.appliesTo).toEqual(["src/**", "lib/**"]);
    expect(setup.tools.flatMap((tool) => tool.problems)).toEqual([]);
  });

  it("reads a project only when it is asked to, and names the ones the tools know", async () => {
    const root = computer({
      "work/shop/AGENTS.md": "Prices in cents.", "work/shop/CLAUDE.md": "See the shop notes.", "work/shop/api/AGENTS.md": "Validate input.", "work/shop/node_modules/x/AGENTS.md": "Not the person's.",
      "work/shop/.cursorrules": "Use the design tokens.", "work/shop/.github/instructions/api.instructions.md": "---\napplyTo: \"api/**\"\n---\nReturn problem details.",
      "work/shop/.mcp.json": JSON.stringify({ mcpServers: { db: {} } }),
    });
    writeFileSync(join(root, ".claude.json"), JSON.stringify({ projects: { [join(root, "work/shop")]: {}, [join(root, "gone")]: {} } }));
    const first = await find(root);
    expect(all(first)).toEqual([]);
    expect(first.projects).toEqual([join(root, "work/shop")]);
    const items = all(await find(root, ["work/shop"]));
    expect(brief(items)).toEqual([
      "claude-code connection project db: ", "claude-code instructions project CLAUDE.md: See the shop notes.", "copilot instructions project api: Return problem details.",
      "cursor instructions project .cursorrules: Use the design tokens.", "shared instructions project AGENTS.md: Prices in cents.", "shared instructions project api/AGENTS.md: Validate input.",
    ]);
    expect(items.find((item) => item.name === "api/AGENTS.md")?.appliesTo).toEqual(["api/**"]);
  });

  it("gives the notes a tool kept to the folder they are about", async () => {
    // The full path: Windows may hand out a short one (RUNNER~1), which no folder is listed under.
    const root = realpathSync.native(computer({ "my-trips/rome/plan.txt": "x" }));
    const name = join(root, "my-trips/rome").replace(/[^A-Za-z0-9]/g, "-");
    for (const [path, text] of Object.entries({ [`${name}/memory/hotel.md`]: "---\nname: hotel\ndescription: Where to stay\n---\nNear the station.", [`${name}/memory/MEMORY.md`]: "- [Hotel](hotel.md)", "-nowhere-at-all/memory/old.md": "Old." })) {
      mkdirSync(dirname(join(root, ".claude/projects", path)), { recursive: true });
      writeFileSync(join(root, ".claude/projects", path), text);
    }
    expect(await folderOfName(name)).toBe(join(root, "my-trips/rome"));
    const first = await find(root);
    expect(first.projects).toEqual([join(root, "my-trips/rome")]);
    expect(first.tools[0]!.problems).toEqual([{ path: join(root, ".claude/projects/-nowhere-at-all/memory"), why: "folder-gone" }]);
    const [note, ...rest] = all(await find(root, ["my-trips/rome"]));
    expect(rest).toEqual([]);
    expect(note).toMatchObject({ kind: "note", name: "hotel", description: "Where to stay", text: "Near the station.", scope: { kind: "project", path: join(root, "my-trips/rome") } });
  });

  it("takes a skill with its scripts, and leaves out keys and what lies outside its folder", async () => {
    const root = computer({
      ".claude/skills/report/SKILL.md": "---\nname: report\ndescription: >\n  Makes the weekly\n  report: with charts\n---\nRun scripts/make.sh.",
      ".claude/skills/report/scripts/make.sh": "echo hi", ".claude/skills/report/reference/terms.md": "Terms.", ".claude/skills/report/.env": "KEY=1", ".claude/skills/report/node_modules/a/b.js": "x",
      "private/letter.txt": "Dear",
    });
    if (posix) {
      chmodSync(join(root, ".claude/skills/report/scripts/make.sh"), 0o755);
      symlinkSync(join(root, "private/letter.txt"), join(root, ".claude/skills/report/letter.txt"));
    }
    const [item] = all(await find(root));
    expect(item!.description).toBe("Makes the weekly report: with charts");
    expect(item!.files.map((file) => [file.path, file.executable])).toEqual([["reference/terms.md", false], ["scripts/make.sh", true]]);
    expect(item!.skipped).toEqual([{ path: ".env", why: "may-hold-keys" }, ...(posix ? [{ path: "letter.txt", why: "outside-folder" }] : [])]);
    const before = item!.hash;
    writeFileSync(join(root, ".claude/skills/report/scripts/make.sh"), "echo changed");
    const [changed] = all(await find(root));
    expect(changed!.id).toBe(item!.id);
    expect(changed!.hash).not.toBe(before);
  });

  it.runIf(posix)("lists a file two tools share once, and names both", async () => {
    const root = computer({ "app/AGENTS.md": "One file.", ".agents/skills/plan/SKILL.md": skill("plan") });
    symlinkSync("AGENTS.md", join(root, "app/CLAUDE.md"));
    mkdirSync(join(root, ".claude"));
    symlinkSync(join(root, ".agents/skills"), join(root, ".claude/skills"));
    const items = all(await find(root, ["app"]));
    expect(items.map((item) => [item.kind, item.tool, item.alsoIn]).sort()).toEqual([["instructions", "claude-code", ["shared"]], ["skill", "claude-code", ["shared"]]]);
  });

  it("follows an import to a text file and to nothing else", async () => {
    const root = computer({
      ".claude/CLAUDE.md": "Be kind.\n@more/style.md\n@../.netrc\n@../keys/credentials.md\nMail me@home.md or `@more/code.md`.", ".claude/more/style.md": "Plain words.\n@../CLAUDE.md",
      ".claude/more/code.md": "Not an import.", ".netrc": "password never", "keys/credentials.md": "password never",
    });
    const items = all(await find(root));
    expect(items.map((item) => item.text.split("\n")[0]).sort()).toEqual(["Be kind.", "Plain words."]);
  });

  it("names what it could not take", async () => {
    const root = computer({ ".codex/AGENTS.md": "x".repeat(TEXT_MAX + 1), ".gemini/settings.json": "{ not json", ".gemini/GEMINI.md": "Hello." });
    const setup = await find(root);
    expect(setup.tools.map((tool) => [tool.id, tool.items.length, tool.problems.map((problem) => problem.why)])).toEqual([["codex", 0, ["too-large"]], ["gemini-cli", 1, ["unreadable"]]]);
    const many = computer(Object.fromEntries(Array.from({ length: ITEMS_MAX + 2 }, (_, index) => [`.codex/prompts/p${index}.md`, `Prompt ${index}`])));
    const [tool] = (await find(many)).tools;
    expect(tool!.items).toHaveLength(ITEMS_MAX);
    expect(tool!.problems).toMatchObject([{ why: "too-many" }]);
  });

  it("reads a head that is not quite YAML", async () => {
    const root = computer({ ".claude/skills/mail/SKILL.md": "---\nname: mail\ndescription: Use when: a mail needs an answer\n---\nAnswer." });
    expect(all(await find(root))[0]!.description).toBe("Use when: a mail needs an answer");
  });

  it("changes nothing on the computer", async () => {
    const root = computer({ ".claude/CLAUDE.md": "A rule.", ".claude/skills/a/SKILL.md": skill("a"), ".codex/AGENTS.md": "B rule.", "app/AGENTS.md": "C rule." });
    const state = () => (readdirSync(root, { recursive: true }) as string[]).sort().map((path) => {
      const info = statSync(join(root, path));
      return [path, info.mtimeMs, info.isFile() ? readFileSync(join(root, path), "utf8") : ""];
    });
    const before = state();
    await find(root, ["app"]);
    expect(state()).toEqual(before);
  });

  it("has every tool's places in one table with names of their own", () => {
    expect(new Set(TOOL_PLACES.map((tool) => tool.id)).size).toBe(TOOL_PLACES.length);
    for (const tool of TOOL_PLACES) for (const place of [...tool.global, ...tool.project]) {
      if (place.shape === "folder") expect(place.ext?.length).toBeGreaterThan(0);
      if (place.shape === "connections") expect(place.key?.length).toBeGreaterThan(0);
    }
  });
});
