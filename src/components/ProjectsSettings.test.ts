// P2-17: the Settings register form sends a one-component project, with the
// identity only when both its fields are filled. P2-22: each check
// command's time limit is edited in minutes and sent back as the whole
// command list; the card names this machine's workspace root.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { CheckProposalView, ComponentTry, ProjectCommandView, ProjectView } from "../../shared/projects";
import {
  argsFitLines, argsToLines, CommandForm, commandStatusText, commandsWith, commandsWithout, commandsWithTimeLimit, draftOf, draftToCommand, draftToProject, linesToArgs, parseTimeLimit, ProjectRow, RiskAreasEditor, riskAreasWith, riskAreasWithLevel, riskAreasWithout, TryResult, WorkspaceRootLine,
} from "./ProjectsSettings";

const draft = { name: " hattera ", path: " /work/hattera ", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: "", commitName: "", commitEmail: "" };

describe("ProjectsSettings register form (P2-17)", () => {
  it("trims fields, leaves an empty integration branch null and sends no identity unless both parts are set", () => {
    expect(draftToProject(draft)).toEqual({
      name: "hattera",
      components: [{ componentId: "app", path: "/work/hattera", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: null, commitIdentity: null }],
    });
    expect(draftToProject({ ...draft, commitName: "Owner" }).components[0]!.commitIdentity).toBeNull();
    expect(draftToProject({ ...draft, commitName: "Owner", commitEmail: "owner@example.invalid", integrationBranch: "v2/integration" }).components[0]).toMatchObject({
      integrationBranch: "v2/integration", commitIdentity: { name: "Owner", email: "owner@example.invalid" },
    });
  });
});

const commands = [
  { kind: "test" as const, cmd: ["pnpm", "test"], cwdRel: "" },
  { kind: "typecheck" as const, cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "", timeoutMs: 20 * 60_000 },
];
const project: ProjectView = {
  id: "01J00000000000000000000000", name: "hattera", createdAt: 1,
  components: [{ componentId: "app", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: null, commands: commands.map((command) => ({ ...command, gate: true, lastTry: null })), riskAreas: [], sandbox: { on: false, setupNetwork: "none", readable: [] }, commitIdentity: null, path: "/work/hattera", createdAt: 1, updatedAt: 1 }],
};

describe("run_checks time limits in Settings (P2-22)", () => {
  it("reads whole minutes in bounds, empty as the default, and refuses the rest", () => {
    expect(parseTimeLimit("")).toBeNull();
    expect(parseTimeLimit(" 15 ")).toBe(15 * 60_000);
    expect(parseTimeLimit("1")).toBe(60_000);
    expect(parseTimeLimit("120")).toBe(120 * 60_000);
    for (const bad of ["0", "121", "2.5", "-3", "ten"]) expect(parseTimeLimit(bad)).toBeUndefined();
  });

  it("changes one command's limit and keeps the others as they are, without the server's own marks", () => {
    expect(commandsWithTimeLimit(project.components[0]!.commands, 0, 5 * 60_000)).toEqual([{ ...commands[0], timeoutMs: 5 * 60_000 }, commands[1]]);
    expect(commandsWithTimeLimit(commands, 0, 5 * 60_000)).toEqual([{ ...commands[0], timeoutMs: 5 * 60_000 }, commands[1]]);
    expect(commandsWithTimeLimit(commands, 1, null)).toEqual([commands[0], { kind: "typecheck", cmd: ["pnpm", "exec", "tsc", "-b"], cwdRel: "" }]);
  });

  it("shows each command with its limit field, the default as placeholder", () => {
    const html = renderToStaticMarkup(createElement(ProjectRow, { project, busy: false, onRemove: vi.fn(), onCommands: vi.fn() }));
    expect(html).toContain('aria-label="Time limit for test, in minutes"');
    expect(html).toContain('value="20"');
    expect(html).toContain('placeholder="10"');
    expect(html).toContain("Empty means 10 minutes.");
    expect(html).toContain("test: pnpm test");
  });

  it("names the workspace root when the server gives one", () => {
    expect(renderToStaticMarkup(createElement(WorkspaceRootLine, { root: "/data/wt" }))).toContain("/data/wt");
    expect(renderToStaticMarkup(createElement(WorkspaceRootLine, { root: null }))).toBe("");
  });
});

describe("adding, editing and removing a check command", () => {
  it("reads one argument per line: empty lines and outer spaces go, inner spaces and shell signs stay in the argument", () => {
    expect(linesToArgs("  pnpm \r\n\n test\n   \n--name=a b && c\n{changed}\n")).toEqual(["pnpm", "test", "--name=a b && c", "{changed}"]);
    expect(linesToArgs(" \n\n")).toEqual([]);
    const cmd = ["pnpm", "vitest", "a b"];
    expect(linesToArgs(argsToLines(cmd))).toEqual(cmd);
    expect(argsFitLines(cmd)).toBe(true);
    for (const odd of [["node", "-e", "a\nb"], ["echo", " x"], ["echo", ""]]) expect(argsFitLines(odd)).toBe(false);
  });

  it("makes a command from the form, and none while it has no argument or a bad time limit", () => {
    const typed = { kind: "lint" as const, args: "pnpm\nlint", folder: " web ", minutes: "5" };
    expect(draftToCommand(typed, null)).toEqual({ kind: "lint", cmd: ["pnpm", "lint"], cwdRel: "web", timeoutMs: 5 * 60_000 });
    expect(draftToCommand({ ...typed, folder: "", minutes: "" }, null)).toEqual({ kind: "lint", cmd: ["pnpm", "lint"], cwdRel: "" });
    expect(draftToCommand({ ...typed, args: "\n " }, null)).toBeNull();
    expect(draftToCommand({ ...typed, minutes: "soon" }, null)).toBeNull();
  });

  it("an edit keeps what was not touched exactly, also what the form cannot show", () => {
    const had = { kind: "test" as const, cmd: ["node", "-e", "a\nb"], cwdRel: "", timeoutMs: 1_500 };
    expect(draftToCommand({ ...draftOf(had), folder: "web" }, had)).toEqual({ ...had, cwdRel: "web" });
    expect(draftToCommand({ ...draftOf(had), minutes: "" }, had)).toEqual({ kind: "test", cmd: had.cmd, cwdRel: "" });
  });

  it("adds at the end, replaces or removes one, and sends no mark of the server's", () => {
    const held = project.components[0]!.commands;
    const added = { kind: "lint" as const, cmd: ["pnpm", "lint"], cwdRel: "" };
    expect(commandsWith(held, null, added)).toEqual([...commands, added]);
    expect(commandsWith(held, 0, added)).toEqual([added, commands[1]]);
    expect(commandsWithout(held, 0)).toEqual([commands[1]]);
  });

  it("offers Add also with no commands, and Edit and Remove on each; the form says how arguments are typed", () => {
    const row = (list: ProjectCommandView[]) => renderToStaticMarkup(createElement(ProjectRow, { busy: false, onRemove: vi.fn(), onCommands: vi.fn(),
      project: { ...project, components: [{ ...project.components[0]!, commands: list }] } }));
    expect(row([])).toContain("Add a check command");
    const html = row(project.components[0]!.commands);
    expect(html).toContain('aria-label="Edit test: pnpm test"');
    expect(html).toContain('aria-label="Remove test: pnpm test"');
    const form = (had: ProjectCommandView | null) => renderToStaticMarkup(createElement(CommandForm, { had, busy: false, onSave: vi.fn(), onClose: vi.fn() }));
    expect(form(null)).toContain("Each line is one argument, not a shell command. The single argument {changed} is replaced by the changed files.");
    expect(form(null)).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(form({ kind: "test", cmd: ["node", "-e", "a\nb"], cwdRel: "", gate: true, lastTry: null })).toContain("cannot be edited line by line");
  });
});

describe("trying a project's commands", () => {
  const sha = "0123456789abcdef";
  const status = (gate: boolean, lastTry: ProjectCommandView["lastTry"]) => commandStatusText({ gate, lastTry });

  it("says of each command whether it is in use, and why", () => {
    expect(status(true, null)).toBe("In use · not tried yet");
    expect(status(false, null)).toBe("Not in use · not tried yet");
    expect(status(true, { outcome: "passed", at: 1, sha })).toBe("In use · passed on the default branch · at 012345678");
    expect(status(false, { outcome: "failed", at: 1, sha, exitCode: 2 })).toBe("Not in use · failed on the default branch with exit code 2, before any change · at 012345678");
    expect(status(false, { outcome: "failed", at: 1, sha: null, exitCode: null })).toBe("Not in use · could not run: it did not start");
    expect(status(false, { outcome: "failed", at: 1, sha: null, exitCode: 127 })).toContain("could not run: exit code 127");
    expect(status(true, { outcome: "no-files", at: 1, sha: null })).toContain("none of the last 50 commits changed a file for it");
  });

  it("warns that work is merged unchecked while none of a component's commands is in use", () => {
    const row = (gate: boolean) => renderToStaticMarkup(createElement(ProjectRow, { busy: false, onRemove: vi.fn(), onCommands: vi.fn(),
      project: { ...project, components: [{ ...project.components[0]!, commands: [{ ...commands[0]!, gate, lastTry: null }] }] } }));
    expect(row(false)).toContain("None of these is in use yet");
    expect(row(true)).not.toContain("None of these is in use yet");
  });

  it("shows the setup's trouble, the files a command was given and left without, and its output", () => {
    const result: ComponentTry = { state: "finished", startedAt: 1, finishedAt: 2, branch: "main", sha, setupFailure: null, leftFiles: ["pnpm-lock.yaml"], kept: null, commands: [
      { kind: "test", cmd: ["vitest", "related", "{changed}"], cwdRel: "web", command: "vitest related {changed}", outcome: "failed", exitCode: 1, durationMs: 5, files: ["./src/a.ts"], filesFrom: "fedcba9876543", skippedFiles: [{ path: "old.ts", why: "deleted" }], leftFiles: ["out/report.xml"], movedTo: "abcabcabcabc", output: ["1 test failed"] },
    ] };
    const html = renderToStaticMarkup(createElement(TryResult, { result }));
    for (const text of ["Latest try, on main at 012345678:", "neither committed nor ignored", "pnpm-lock.yaml", "vitest related {changed}", "exit code 1", "./src/a.ts", "from commit fedcba987", "old.ts (deleted)", "out/report.xml", "another commit: abcabcabc", "1 test failed"]) expect(html).toContain(text);
    expect(renderToStaticMarkup(createElement(TryResult, { result: { ...result, setupFailure: "setup pnpm install failed" } }))).toContain("no command was run: setup pnpm install failed");
    expect(renderToStaticMarkup(createElement(TryResult, { result: { state: "error", startedAt: 1, finishedAt: 2, error: "no commits yet" } }))).toContain("The commands could not be tried: no commits yet");
  });
});

describe("check commands a teammate proposed", () => {
  const bare: ProjectView = { ...project, components: [{ ...project.components[0]!, commands: [] }] };
  const proposal: CheckProposalView = {
    id: "01J00000000000000000000001", projectId: project.id, componentId: "app", runId: "run-1", botId: "bot-1",
    commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "", why: "The unit tests pass." }], createdAt: 1, status: "pending", decidedAt: null,
  };

  it("shows a component with no commands as merged unchecked, and its proposals with who proposed them and Approve and Dismiss", () => {
    const html = renderToStaticMarkup(createElement(ProjectRow, { project: bare, busy: false, onRemove: vi.fn(), onCommands: vi.fn(), proposals: [proposal], botName: () => "Builder" }));
    expect(html).toContain("No check commands: Hattera merges this project&#x27;s work without checking it.");
    expect(html).toContain("Nothing runs until you approve them. An approved command is in use only after you choose Try it and it passes.");
    expect(html).toContain("From Builder:");
    expect(html).toContain("test: pnpm test");
    expect(html).toContain("The unit tests pass.");
    expect(html).toContain(">Approve</button>");
    expect(html).toContain(">Dismiss</button>");
  });

  it("offers Dismiss all only when a component has several, and the row is the spot its Needs you item links to", () => {
    const row = (proposals: CheckProposalView[]) => renderToStaticMarkup(createElement(ProjectRow, { project: bare, busy: false, onRemove: vi.fn(), onCommands: vi.fn(), proposals }));
    expect(row([proposal])).not.toContain("Dismiss all");
    const several = row([proposal, { ...proposal, id: "01J00000000000000000000002" }]);
    expect(several).toContain(">Dismiss all</button>");
    expect(several).toContain(`id="routing-project-${project.id}"`);
  });

  it("shows no proposal under another component", () => {
    const html = renderToStaticMarkup(createElement(ProjectRow, { project: bare, busy: false, onRemove: vi.fn(), onCommands: vi.fn(), proposals: [{ ...proposal, componentId: "web" }] }));
    expect(html).not.toContain("Approve");
  });
});

describe("risk areas in Settings (assurance routing, slice 2)", () => {
  const areas = [{ pattern: "server/billing/**", risk: "high" as const }, { pattern: "docs/*.md", risk: "normal" as const }];

  it("adds a trimmed pattern at the end, and refuses an empty or repeated one", () => {
    expect(riskAreasWith(areas, " migrations/** ", "high")).toEqual([...areas, { pattern: "migrations/**", risk: "high" }]);
    expect(riskAreasWith(areas, "  ", "high")).toBeNull();
    expect(riskAreasWith(areas, "server/billing/**", "normal")).toBeNull();
  });

  it("changes one area's level, or removes one, and keeps the rest as they are", () => {
    expect(riskAreasWithLevel(areas, 1, "high")).toEqual([areas[0], { pattern: "docs/*.md", risk: "high" }]);
    expect(riskAreasWithout(areas, 0)).toEqual([areas[1]]);
  });

  it("lists each area with its level and a remove button, and an add row", () => {
    const html = renderToStaticMarkup(createElement(RiskAreasEditor, { areas, busy: false, onSave: vi.fn() }));
    expect(html).toContain('data-risk-area="server/billing/**"');
    expect(html).toContain('aria-label="Risk of server/billing/**"');
    expect(html).toContain('aria-label="Remove docs/*.md"');
    expect(html).toContain('aria-label="Risk area path"');
    expect(html).toContain('placeholder="server/billing/**"');
    expect(html).toContain(">High</option>");
    expect(html).toContain(">Normal</option>");
    // Nothing typed yet: Add is off.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
  });

  it("says when a component has none, and shows the editor under each component of a row given onRiskAreas", () => {
    expect(renderToStaticMarkup(createElement(RiskAreasEditor, { areas: [], busy: false, onSave: vi.fn() }))).toContain("No risk areas.");
    const withAreas: ProjectView = { ...project, components: [{ ...project.components[0]!, riskAreas: areas }] };
    expect(renderToStaticMarkup(createElement(ProjectRow, { project: withAreas, busy: false, onRemove: vi.fn(), onCommands: vi.fn(), onRiskAreas: vi.fn() })))
      .toContain('data-risk-area="docs/*.md"');
    expect(renderToStaticMarkup(createElement(ProjectRow, { project: withAreas, busy: false, onRemove: vi.fn(), onCommands: vi.fn() }))).not.toContain("data-risk-areas");
  });
});
