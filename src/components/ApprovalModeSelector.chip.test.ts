// The composer's permission chip says the mode's name, and the menu shows a
// mode this window cannot grant greyed with its reason instead of hiding it
// (ui-plan QW-5, gap audit G11).
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalMode } from "../../shared/approval-mode";

const fixture = vi.hoisted(() => ({ open: false }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: () => [fixture.open, (next: boolean | ((current: boolean) => boolean)) => {
    fixture.open = typeof next === "function" ? next(fixture.open) : next;
  }],
}));
import { ApprovalModeSelector } from "./ApprovalModeSelector";

type Props = { children?: ReactNode; role?: string; onClick?: () => void; disabled?: boolean; "aria-haspopup"?: string; "aria-disabled"?: boolean };
type Node = ReactElement<Props>;
function nodes(value: ReactNode): Node[] {
  if (!isValidElement(value)) return [];
  const node = value as Node;
  return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
}
function render(props: { driverKind?: string; approvalMode?: ApprovalMode; trustedModesAvailable?: boolean; busy?: boolean; onSelect?: (mode: ApprovalMode) => void }) {
  let tree: ReactNode;
  function Capture() {
    tree = ApprovalModeSelector({ providerName: "Engine", driverKind: props.driverKind ?? "claudeAgent", approvalMode: props.approvalMode ?? "ask",
      onSelect: props.onSelect ?? (() => {}), trustedModesAvailable: props.trustedModesAvailable, busy: props.busy });
    return tree;
  }
  return { html: renderToStaticMarkup(createElement(Capture)), nodes: nodes(tree) };
}
const items = (tree: Node[]) => tree.filter((node) => node.props.role === "menuitemradio");
const text = (node: Node) => renderToStaticMarkup(node).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
beforeEach(() => { fixture.open = false; });

describe("permission chip", () => {
  it.each([
    ["ask", "Ask"],
    ["edits", "Edits"],
    ["auto", "Auto"],
    ["full", "Full access"],
  ] as const)("names the %s mode on the composer chip", (mode, name) => {
    const trigger = render({ approvalMode: mode }).nodes.find((node) => node.props["aria-haspopup"] === "menu")!;
    expect(text(trigger)).toBe(name);
  });

  it("marks Full access in the warning tone and no other mode", () => {
    const chip = (mode: ApprovalMode) => renderToStaticMarkup(render({ approvalMode: mode }).nodes.find((node) => node.props["aria-haspopup"] === "menu")!);
    expect(chip("full")).toContain("text-warning");
    expect(chip("ask")).not.toContain("text-warning");
  });
});

describe("modes this window cannot grant", () => {
  it("lists Full access greyed with its reason, and choosing it does nothing", () => {
    const onSelect = vi.fn();
    fixture.open = true;
    const { nodes: tree } = render({ trustedModesAvailable: false, onSelect });
    const full = items(tree).find((node) => text(node).startsWith("Full access"))!;
    expect(full).toBeDefined();
    expect(full.props.disabled).toBe(true);
    expect(text(full)).toContain("Needs Hattera on this computer");
    full.props.onClick!();
    expect(onSelect).not.toHaveBeenCalled();
    const ask = items(tree).find((node) => text(node).startsWith("Ask for approval"))!;
    expect(ask.props.disabled).toBe(false);
    expect(text(ask)).not.toContain("Needs Hattera on this computer");
  });

  it("greys Codex's Full access and Custom alike, and still lists no mode the provider lacks", () => {
    fixture.open = true;
    const listed = items(render({ driverKind: "codex", trustedModesAvailable: false }).nodes);
    expect(listed.map((node) => text(node).split(" ")[0])).toEqual(["Ask", "Approve", "Full", "Custom"]);
    for (const node of listed.slice(2)) {
      expect(node.props.disabled).toBe(true);
      expect(text(node)).toContain("Needs Hattera on this computer");
    }
  });

  it("greys Antigravity's full-access Auto with the same reason", () => {
    fixture.open = true;
    const listed = items(render({ driverKind: "antigravityAgent", trustedModesAvailable: false }).nodes);
    const full = listed.find((node) => text(node).startsWith("Auto (full access)"))!;
    expect(full.props.disabled).toBe(true);
    expect(text(full)).toContain("Needs Hattera on this computer");
  });

  it("shows no reason line where the desktop can grant every mode", () => {
    fixture.open = true;
    expect(render({ trustedModesAvailable: true }).html).not.toContain("Needs Hattera on this computer");
  });
});
