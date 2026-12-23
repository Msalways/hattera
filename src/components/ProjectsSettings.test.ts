// P2-17: the Settings register form sends a one-component project, with the
// identity only when both its fields are filled. P2-22: each check
// command's time limit is edited in minutes and sent back as the whole
// command list; the card names this machine's workspace root.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { CheckProposalView, ProjectView } from "../../shared/projects";
import {
  commandsWithTimeLimit, draftToProject, parseTimeLimit, ProjectRow, RiskAreasEditor, riskAreasWith, riskAreasWithLevel, riskAreasWithout, WorkspaceRootLine,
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
  components: [{ componentId: "app", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: null, commands, riskAreas: [], commitIdentity: null, path: "/work/hattera", createdAt: 1, updatedAt: 1 }],
};

describe("run_checks time limits in Settings (P2-22)", () => {
  it("reads whole minutes in bounds, empty as the default, and refuses the rest", () => {
    expect(parseTimeLimit("")).toBeNull();
    expect(parseTimeLimit(" 15 ")).toBe(15 * 60_000);
    expect(parseTimeLimit("1")).toBe(60_000);
    expect(parseTimeLimit("120")).toBe(120 * 60_000);
    for (const bad of ["0", "121", "2.5", "-3", "ten"]) expect(parseTimeLimit(bad)).toBeUndefined();
  });

  it("changes one command's limit and keeps the others as they are", () => {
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

describe("check commands a teammate proposed", () => {
  const bare: ProjectView = { ...project, components: [{ ...project.components[0]!, commands: [] }] };
  const proposal: CheckProposalView = {
    id: "01J00000000000000000000001", projectId: project.id, componentId: "app", runId: "run-1", botId: "bot-1",
    commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "", why: "The unit tests pass." }], createdAt: 1, status: "pending", decidedAt: null,
  };

  it("shows a component with no commands as merged unchecked, and its proposals with who proposed them and Approve and Dismiss", () => {
    const html = renderToStaticMarkup(createElement(ProjectRow, { project: bare, busy: false, onRemove: vi.fn(), onCommands: vi.fn(), proposals: [proposal], botName: () => "Builder" }));
    expect(html).toContain("No check commands: Hattera merges this project&#x27;s work without checking it.");
    expect(html).toContain("Nothing runs until you approve them.");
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
