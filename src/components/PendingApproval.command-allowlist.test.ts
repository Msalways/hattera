import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ admin: true as boolean | null, dispatch: vi.fn() }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ dispatch: fixture.dispatch }),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));

import { THIS_ACTION, type LastingAllow } from "../../shared/lasting-allow";
import { pendingApprovals, PendingApprovalActions, PendingApprovalPanel } from "./PendingApproval";
import * as stubbedStore from "@/state/store";

const commandAllowlist = { command: "git status --short", cwd: "/work/project", providerInstanceId: "claude" };
const bot = { id: "bot-1", name: "Scout" } as Bot;
function message(extra: Partial<NonNullable<Message["card"]>> = {}): Message {
  return {
    id: "approval-1", at: 1, role: "bot", kind: "options",
    card: { title: "Approval needed", subtitle: commandAllowlist.command, options: ["Allow", "Deny"],
      tool: "Bash", requestId: "request-1", allowSession: true, commandAllowlist, ...extra },
  };
}
type Node = ReactElement<{ children?: ReactNode; onClick?: () => void; "data-always"?: string }>;
function nodes(value: ReactNode): Node[] {
  if (!isValidElement(value)) return [];
  const node = value as Node;
  return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
}
function view(extra: Partial<NonNullable<Message["card"]>> = {}) {
  const pending = pendingApprovals([message(extra)])[0]!;
  const tree = PendingApprovalActions({ pending, bot, threadId: "thread-1", onCancelTurn: vi.fn() });
  const buttons = nodes(tree).filter((node) => node.type === "button");
  // What each "Always allow" covers is in its data-always.
  const always = (kind: string) => buttons.find((button) => button.props["data-always"] === kind);
  return { html: renderToStaticMarkup(tree), buttons, always };
}

beforeEach(() => { fixture.admin = true; fixture.dispatch.mockReset(); });

describe("remembering exact command approvals", () => {
  it("shows the complete command being remembered even when the provider summary was truncated", () => {
    const fullCommand = `git diff ${"path/to/another-file ".repeat(30)}-- final-file.txt`;
    const summary = fullCommand.slice(0, 200) + "…";
    const pending = pendingApprovals([message({ subtitle: summary, commandAllowlist: { ...commandAllowlist, command: fullCommand } })])[0]!;
    const html = renderToStaticMarkup(createElement(PendingApprovalPanel, { pending, count: 1, index: 0 }));
    expect(html).toContain(fullCommand);
    expect(html).toContain("-- final-file.txt");
    expect(html).not.toContain(summary);
  });

  it("keeps the provider summary when there is no exact command to remember", () => {
    const summary = "Review the proposed file changes.";
    const pending = pendingApprovals([message({ subtitle: summary, commandAllowlist: undefined })])[0]!;
    expect(renderToStaticMarkup(createElement(PendingApprovalPanel, { pending, count: 1, index: 0 }))).toContain(summary);
  });

  it("forwards eligibility supplied by the server without deriving a grant from the tool label", () => {
    expect(pendingApprovals([message()])[0]?.commandAllowlist).toEqual(commandAllowlist);
    expect(pendingApprovals([message({ commandAllowlist: undefined })])[0]?.commandAllowlist).toBeUndefined();
    expect(view({ commandAllowlist: undefined }).always("command")).toBeUndefined();
  });

  it("answers and remembers in one action without a separate preference update", () => {
    const result = view();
    expect(result.always("command")!.props.children).toBe("Always allow this command");
    expect(result.html).toContain("/work/project");
    // the same command for this conversation only stays on offer beside it
    expect(result.always("action")).toBeDefined();
    result.always("command")!.props.onClick!();
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "decideRequest", threadId: "thread-1", requestId: "request-1", behavior: "allow", rememberCommand: true,
      alwaysAllow: undefined, always: undefined,
    }));
  });

  it("keeps Allow once and Deny from saving a grant", () => {
    for (const [label, behavior] of [["Allow once", "allow"], ["Deny", "deny"]]) {
      fixture.dispatch.mockClear();
      view().buttons.find((button) => [button.props.children].flat()[0] === label)!.props.onClick!();
      expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        behavior, rememberCommand: undefined, alwaysAllow: undefined, always: undefined,
      }));
    }
  });

  it.each([false, null])("keeps bot-wide grants unavailable without owner/admin authority (%s)", (admin) => {
    fixture.admin = admin;
    const result = view();
    expect(result.always("command")).toBeUndefined();
    expect(result.always("action")!.props.children).toBe("Always allow: this exact action (in this conversation)");
    expect(result.html).toContain("Allow once");
  });

  it("preserves session approval for requests without an exact command", () => {
    view({ commandAllowlist: undefined }).always("action")!.props.onClick!();
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      behavior: "allow", always: true, rememberCommand: undefined,
    }));
  });

  it("keeps peer grants separate from provider command rules", () => {
    const result = view({ allowKey: "peer:teammate" });
    expect(result.always("command")).toBeUndefined();
    result.always("grant")!.props.onClick!();
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      alwaysAllow: { botId: bot.id, key: "peer:teammate" }, always: undefined, rememberCommand: undefined,
    }));
  });

  it("never offers remembered commands on a durable confirmation", () => {
    const result = view({ routineRequest: { version: 1, requestId: "request-1", botId: bot.id, threadId: "thread-1", createdAt: 1,
      operation: { action: "run_now", routineId: "routine-1", expectedUpdatedAt: 1 } } });
    expect(result.html).not.toContain("Always allow");
    expect(result.html).toContain("Confirm");
  });
});

describe("one card shape: Allow once, each Always allow by name, Deny, and what each does (UI-14)", () => {
  it("says in one line what each answer does, naming the folder a remembered command runs in", () => {
    const html = view().html;
    expect(html).toContain("Allow once runs it this time. Always allow this: this exact command runs without asking in /work/project, for this bot and provider. It is listed in Details. In this conversation means until it starts over or Hattera restarts. Hattera does not follow which files a command touches, but an Always allow that Hattera keeps asks again when a command names Hattera&#x27;s own data. The bot can change what this command runs, for example by editing a script it calls. Deny tells Scout no.");
  });

  it("names the provider's session allow, or the grant the bot keeps", () => {
    expect(view({ commandAllowlist: undefined }).html).toContain("In this conversation means until it starts over or Hattera restarts.");
    expect(view({ allowKey: "peer:teammate" }).html).toContain("Always allow this: Scout stops asking about peer:teammate.");
  });

  it("leaves Always allow out of the line when there is nothing to keep", () => {
    const html = view({ commandAllowlist: undefined, allowSession: undefined }).html;
    expect(html).not.toContain("Always allow");
    expect(html).toContain("Allow once runs it this time. Deny tells Scout no.");
  });
});

describe("an engine that takes no one-time yes", () => {
  const lastingOnly = { allowOnce: false as const, lastingAllows: [
    { id: "server", scope: { kind: "agent" as const, label: "Every tool of this server" }, lasts: "agent" as const },
    { id: "tool", scope: { kind: "agent" as const }, lasts: "agent" as const },
  ] };
  const panel = (extra: Partial<NonNullable<Message["card"]>>) => renderToStaticMarkup(createElement(PendingApprovalPanel, {
    pending: pendingApprovals([message(extra)])[0]!, count: 1, index: 0 }));

  it("offers no Allow once and names each lasting yes, none of them the main button", () => {
    const result = view(lastingOnly);
    expect(result.html).not.toContain("Allow once");
    expect(result.html).not.toContain("data-approval-primary");
    // a saved command is answered with a one-time yes, so it is not offered either
    expect(result.always("command")).toBeUndefined();
    const choices = result.buttons.filter((button) => button.props["data-always"]);
    expect(choices.map((button) => button.props.children)).toEqual(["Always allow: Every tool of this server (kept by the agent)", "Always allow: what the agent decides (kept by the agent)"]);
    expect(result.html).toContain("It may last longer than this session and cover more than this action. Deny tells Scout no.");
    expect(panel(lastingOnly)).toContain("This agent cannot be allowed just once. You can deny it, or choose a permission the agent keeps for good.");
  });

  it("sends exactly the lasting yes that was picked", () => {
    view(lastingOnly).buttons.filter((button) => button.props["data-always"])[1]!.props.onClick!();
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ behavior: "allow", lastingId: "tool", rememberCommand: undefined }));
  });

  it("says who would hold the lasting yes: one Hattera holds can be removed", () => {
    const folder = { allowOnce: false as const, lastingHeldBy: "hattera" as const,
      lastingAllows: [{ id: "f", scope: { kind: "folder-edits" as const, folder: "/work/other" }, lasts: "conversation" as const }] };
    expect(panel(folder)).toContain("a permission that Hattera keeps for this conversation and you can remove in Settings");
    expect(panel(folder)).not.toContain("the agent keeps");
    expect(view(folder).html).not.toContain("the agent keeps");
  });

  it("can only be denied where a lasting yes is not allowed", () => {
    const extra = { allowOnce: false as const, allowSession: undefined };
    expect(view(extra).html).not.toContain("Always allow");
    expect(view(extra).html).not.toContain("Allow once");
    expect(panel(extra)).toContain("You can only deny it.");
  });

  it("says on a command's card, and only there, that its files are not followed", () => {
    const says = "Hattera does not follow which files a command touches, but an Always allow that Hattera keeps asks again when a command names Hattera&#x27;s own data.";
    const lastingAllows: LastingAllow[] = [{ ...THIS_ACTION, forCommand: true }];
    // the server says so, whatever the tool is called
    expect(view({ lastingAllows, tool: "Monitor", commandAllowlist: undefined }).html).toContain(says);
    expect(view({ lastingAllows }).html).toContain(says);
    expect(view({ lastingAllows: [THIS_ACTION], tool: "Write", commandAllowlist: undefined }).html).not.toContain(says);
    // nothing lasting that Hattera would apply
    expect(view({ allowSession: undefined, commandAllowlist: undefined }).html).not.toContain(says);
    // the saved command is a lasting choice too, also as the only one
    const saved = view({ allowSession: undefined });
    expect(saved.buttons.filter((button) => button.props["data-always"]).map((button) => button.props["data-always"])).toEqual(["command"]);
    expect(saved.html).toContain(says);
    expect(view({ lastingAllows: [{ id: "a", scope: { kind: "agent", label: "Allow everything" }, lasts: "agent", forCommand: true }], commandAllowlist: undefined }).html).not.toContain(says);
  });

  it("says that the bot can change what a command runs, whoever keeps the yes", () => {
    const says = "The bot can change what this command runs, for example by editing a script it calls.";
    for (const extra of [{ allowSession: undefined }, { lastingAllows: [THIS_ACTION] }, { commandAllowlist: undefined, tool: "Monitor", lastingAllows: [{ id: "a", scope: { kind: "agent" as const }, lasts: "agent" as const, forCommand: true as const }] }]) {
      expect(view(extra).html).toContain(says);
    }
    expect(view({ tool: "Write", commandAllowlist: undefined }).html).not.toContain(says);
    expect(view({ allowSession: undefined, commandAllowlist: undefined }).html).not.toContain(says);
  });

  it("does not offer to save a command that would ask every time, and still shows it whole", () => {
    const result = view({ commandAlwaysAsks: true, allowSession: undefined });
    expect(result.always("command")).toBeUndefined();
    const html = renderToStaticMarkup(createElement(PendingApprovalPanel, { pending: pendingApprovals([message({ commandAlwaysAsks: true, subtitle: "git…" })])[0]!, count: 1, index: 0 }));
    expect(html).toContain(commandAllowlist.command);
  });

  it("names the scope and the length of every lasting yes, narrowest first, and sends the one picked", () => {
    const lastingAllows: LastingAllow[] = [
      THIS_ACTION,
      { id: "p", scope: { kind: "command-prefix", prefix: "npm test" }, lasts: "conversation" },
      { id: "t", scope: { kind: "tool", tool: "Bash" }, lasts: "turn" },
      { id: "e", scope: { kind: "folder-edits", folder: "/work", visibleOnly: true }, lasts: "conversation" },
      { id: "s", scope: { kind: "site", host: "example.com" }, lasts: "conversation" },
    ];
    const result = view({ lastingAllows });
    const choices = result.buttons.filter((button) => button.props["data-always"]);
    expect(choices.map((button) => button.props.children)).toEqual([
      "Always allow: this exact action (in this conversation)",
      "Always allow this command",
      "Always allow: commands that start with npm test, each run on its own (in this conversation)",
      "Always allow: every use of Bash (until this turn ends)",
      "Always allow: every file edit in /work, except hidden files (in this conversation)",
      "Always allow: web pages from example.com (in this conversation)",
    ]);
    choices[2]!.props.onClick!();
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lastingId: "p", rememberCommand: undefined }));
  });
});

describe("a command that cannot be undone (F5)", () => {
  const panel = (command: string) => renderToStaticMarkup(createElement(PendingApprovalPanel, {
    pending: pendingApprovals([message({ subtitle: command, commandAllowlist: { ...commandAllowlist, command } })])[0]!, count: 1, index: 0 }));
  it("is tinted and says so", () => {
    const html = panel("rm -rf build && git push --force");
    expect(html).toContain('data-destructive="true"');
    expect(html).toContain("bg-warning/10");
    expect(html).toContain("may not come back");
  });
  it("leaves a harmless command plain", () => {
    const html = panel("git status --short");
    expect(html).not.toContain("data-destructive");
    expect(html).not.toContain("may not come back");
  });
});
