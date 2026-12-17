import { readFileSync } from "node:fs";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import type { ApprovalModeSelector } from "./ApprovalModeSelector";
import type { ModelPicker } from "./ModelPicker";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { showThreads: true, advanced: true, menus: [] as { ariaLabel: string; items: { key: string; disabled?: boolean; heading?: string; active?: boolean }[] }[], dispatch: vi.fn(), canWrite: null as boolean | null, showToolCalls: false, platform: "other", localReasonCode: "cua-driver-unavailable", localMessage: "", model: null as ComponentProps<typeof ModelPicker> | null,
    approval: null as ComponentProps<typeof ApprovalModeSelector> | null };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.showToolCalls ? { features: { showToolCalls: true } } : null,
      instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available", authenticated: true }, models: { default: "thread-model", options: [] } } satisfies InstanceInfo] },
    dispatch: fixture.dispatch,
  }) };
});
// The real useCaptionChrome rides along: it only asks this module for the
// window chrome, and these tests render the desktop-neutral layout.
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: fixture.platform }, localComputer: { available: false, reasonCode: fixture.localReasonCode, message: fixture.localMessage } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/thread-preferences")>(),
  useShowThreads: () => fixture.showThreads,
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
// Record every popover menu's items; the trigger still renders so the markup
// assertions elsewhere in this file see the same header.
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { ariaLabel: string; items: never[]; renderTrigger: (state: { open: boolean }) => unknown }) => {
    fixture.menus.push({ ariaLabel: props.ariaLabel, items: props.items });
    return props.renderTrigger({ open: false });
  },
}));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => fixture.canWrite }));
vi.mock("./CitationUI", async (importOriginal) => ({
  ...await importOriginal<typeof import("./CitationUI")>(),
  CitationSelectionToolbar: () => createElement("span", { "data-testid": "citation-toolbar" }),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: (props: ComponentProps<typeof ModelPicker>) => {
  fixture.model = props;
  return createElement("span", { "data-test-model-control": true });
} }));
vi.mock("./ApprovalModeSelector", async (importOriginal) => ({ ...await importOriginal<typeof import("./ApprovalModeSelector")>(), ApprovalModeSelector: (props: ComponentProps<typeof ApprovalModeSelector>) => {
  fixture.approval = props;
  return createElement("span", { "data-test-approval-control": true });
} }));

const { ChatView, ErrorRow, FailedTurnRow, NewConversationInstead, claudeUpdateTarget } = await import("./ChatView");
const { activityPreview } = await import("@/lib/failed-turn");
afterAll(() => vi.unstubAllGlobals());

const bot: Bot = { avatarUrl: null, createdAt: 0,
  id: "bot", threadId: "selected", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: true, messages: [],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle",
    modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};

describe("Advanced mode in the header menu", () => {
  const inspector = () => {
    fixture.menus = [];
    renderToStaticMarkup(createElement(ChatView, { bot }));
    const more = fixture.menus.find((menu) => menu.ariaLabel === "More")!;
    return more.items.find((item) => item.key === "inspector")!;
  };

  it("keeps the inspector visible but locked, labelled for Advanced mode, in Simple mode", () => {
    fixture.advanced = false;
    const item = inspector();
    expect(item.disabled).toBe(true);
    expect(item.heading).toBe("In Advanced mode");
    fixture.advanced = true;
  });

  it("leaves the inspector exactly as it was in Advanced mode", () => {
    fixture.advanced = true;
    const item = inspector();
    expect(item.disabled).toBeFalsy();
    expect(item.heading).toBeUndefined();
  });
});

describe("header name", () => {
  it("renames only from the bot's settings in Simple mode: no pencil, and the whole pill opens them", () => {
    fixture.advanced = false;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).not.toContain('aria-label="Rename Pepper"');
    // one button holds the avatar and the name together
    const pill = markup.match(/<button[^>]*data-chathead-pill="true"[^>]*>([\s\S]*?)<\/button>/);
    expect(pill?.[0]).toContain('aria-label="Open Pepper&#x27;s profile"');
    expect(pill?.[1]).toContain(">Pepper</span>");
    expect(pill?.[0]).toContain("rounded-full");
    fixture.advanced = true;
  });

  it("keeps the rename pencil in Advanced mode, inside the same pill as the avatar and name", () => {
    fixture.advanced = true;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const start = markup.indexOf('<div data-chathead-pill="true"');
    expect(start).toBeGreaterThan(-1);
    const pill = markup.slice(start, markup.indexOf("data-chathead-controls"));
    expect(pill).toContain('aria-label="Open Pepper&#x27;s profile"');
    expect(pill).toContain("Rename Pepper");
  });

  it("shows the working row and Stop at once after a send, before the server's busy frame (C4)", () => {
    fixture.advanced = false;
    const sent = { id: "optimistic-s1", role: "user", kind: "text", text: "run the tests", at: 2, sendId: "s1", parentId: null } as Bot["messages"][number];
    const idle = { ...bot, busy: false, messages: [], tasks: [] };
    const sending = renderToStaticMarkup(createElement(ChatView, { bot: { ...idle, messages: [sent], activeLeafId: sent.id } }));
    expect(sending).toContain("turn-presence");
    expect(sending).toContain("Stop this turn");
    const settled = renderToStaticMarkup(createElement(ChatView, { bot: { ...idle, messages: [{ ...sent, id: "m1" }], activeLeafId: "m1" } }));
    expect(settled).not.toContain("turn-presence");
    expect(settled).not.toContain("Stop this turn");
  });

  it("draws no working dots in the header pill, keeping one width, while a status still tells a screen reader", () => {
    for (const advanced of [true, false]) {
      fixture.advanced = advanced;
      const busyMarkup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: true, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: true })) } }));
      const idleMarkup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
      const pillOf = (markup: string) => {
        const start = markup.indexOf("data-chathead-pill");
        return markup.slice(start, markup.indexOf("data-chathead-status", start));
      };
      expect(pillOf(busyMarkup)).not.toContain("animate-status-pulse");
      // the same pill markup busy or not, so its width cannot change
      expect(pillOf(busyMarkup)).toBe(pillOf(idleMarkup));
      expect(busyMarkup).toMatch(/<span role="status" class="sr-only" data-chathead-status="true">Working…<\/span>/);
      expect(idleMarkup).toMatch(/<span role="status" class="sr-only" data-chathead-status="true"><\/span>/);
      // the turn stays visible without the dots: one Stop, in the composer
      // beside the message box, never a second one in the header (QW-7)
      expect(busyMarkup.match(/Stop this turn/g)).toHaveLength(1);
      expect(busyMarkup.indexOf("Stop this turn")).toBeGreaterThan(busyMarkup.indexOf("data-composer-actions"));
      expect(idleMarkup).not.toContain("Stop this turn");
      // handoffs still running count as work to stop
      const waitingMarkup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, waitingForTeammates: true,
        tasks: bot.tasks!.map((task) => ({ ...task, waitingForTeammates: true })) } }));
      expect(waitingMarkup.match(/Stop this turn/g)).toHaveLength(1);
    }
    fixture.advanced = true;
  });

  // F10: the header's layout is the component's, not a skin's. Midnight used
  // to centre the bot as a framed pill in a three-column grid while Hattera
  // overrode it to a left-aligned row; now every skin gets the one row.
  it("puts the bot on the left and the controls on the right, in every skin", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const row = (markup.match(/data-chathead-row="true" class="([^"]*)"/)?.[1] ?? "").split(" ");
    expect(row).toEqual(expect.arrayContaining(["flex", "items-center"]));
    expect(row.some((name) => /grid|col-start|justify-self/.test(name))).toBe(false);
    const identity = (markup.match(/data-chathead-identity="true" class="([^"]*)"/)?.[1] ?? "").split(" ");
    expect(identity).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
    expect(identity.some((name) => /justify-self|col-start/.test(name))).toBe(false);
    const pill = markup.match(/data-chathead-pill="true" class="([^"]*)"/)?.[1] ?? "";
    expect(pill).not.toMatch(/\bborder\b|\bbg-control/);
  });
});

describe("reading column (M15)", () => {
  // On a wide window the bubbles ran to the window's right edge while the
  // message box stopped short of it. Both now share one centred column.
  it("centres the transcript and the message box in the same column", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
    const log = markup.match(/<div class="([^"]*)"[^>]*role="log"/)?.[1].split(" ") ?? [];
    expect(log).toEqual(expect.arrayContaining(["mx-auto", "w-full", "max-w-chat"]));
    const dock = markup.slice(markup.indexOf('role="log"'));
    // the dock's column adds back the 1.25rem gutters its rows pad themselves with
    // (a flex column too, so the run card can give way to a long draft)
    expect(dock).toMatch(/class="mx-auto [^"]*\bw-full max-w-\[calc\(var\(--container-chat\)\+2\.5rem\)\][^"]*"[^>]*>[\s\S]*data-composer-row/);
  });

  it("declares the column once, as a theme size every skin shares", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const theme = css.slice(css.indexOf("@theme {"), css.indexOf("}", css.indexOf("--container-chat")));
    expect(theme).toMatch(/--container-chat: 50rem;/);
    expect(css).not.toMatch(/\[data-tour="composer"\][^{]*\{[^}]*max-width/);
  });
});

describe("glass header", () => {
  it("floats the header over the transcript, which starts below it and scrolls on underneath", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const frame = markup.indexOf("data-glass-frame");
    const header = markup.indexOf('data-glass-bar="top"');
    const name = markup.indexOf("data-chathead-row");
    const scroller = markup.indexOf('class="glass-scroller ');
    expect(frame).toBeGreaterThan(-1);
    expect(frame).toBeLessThan(header);
    expect(header).toBeLessThan(name);
    expect(name).toBeLessThan(scroller);
    // The glass is tinted with the chat's own background, not the sidebar's.
    expect(markup.slice(frame, header)).toContain("[--glass-tint:var(--color-app)]");
    // The transcript is padded by the header's measured height.
    expect(markup.slice(scroller)).toMatch(/class="glass-scroller-content[^"]*"[^>]*role="log"/);
  });
});

describe("room under the message box", () => {
  it("keeps keyboard focus and scrolled-to rows clear of the docked message box", () => {
    // The dock floats over the scroller's bottom. The rows are padded by its
    // height, but scrolling a row into view (Tab to a reply's Copy, opening
    // the edit box) aimed at the scroller's own bottom edge, under the dock.
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const scroller = /<div class="glass-scroller [^"]*"([^>]*)>/.exec(markup)!;
    expect(scroller[1]).toContain('style="scroll-padding-bottom:calc(64px + 0.75rem)"');
    expect(markup).toContain('style="padding-bottom:calc(64px + 0.75rem)"');
  });
});

describe("thread control placement", () => {
  it.each([true, false])("leaves All threads to the sidebar in both modes (advanced: %s)", (advanced) => {
    fixture.advanced = advanced;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).not.toContain('aria-label="All threads"');
    expect(markup).toContain('data-testid="chat-more"');
    fixture.advanced = true;
  });

  it.each([true, false])("calls from the composer beside dictation, not the header (advanced %s)", (advanced) => {
    fixture.advanced = advanced;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const header = markup.slice(markup.indexOf("data-chathead-controls"), markup.indexOf("data-composer-row"));
    expect(header).not.toContain("data-call-button");
    expect(markup).not.toContain('data-call-button="header"');
    const actions = markup.slice(markup.indexOf("data-composer-actions"));
    expect(actions).toContain('data-call-button="composer"');
    expect(markup.match(/data-call-button=/g)).toHaveLength(1);
    fixture.advanced = true;
  });

  it("hides the call button once there is text, leaving Send alone at the end", async () => {
    const { restoreComposerDraft } = await import("@/lib/drafts");
    restoreComposerDraft("bot:bot:selected", { text: "hello", attachments: [] });
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(markup).not.toContain("data-call-button");
      expect(markup.slice(markup.indexOf("data-composer-actions"))).toContain('aria-label="Send message"');
    } finally {
      restoreComposerDraft("bot:bot:selected", { text: "", attachments: [] });
    }
    expect(renderToStaticMarkup(createElement(ChatView, { bot }))).toContain('data-call-button="composer"');
  });

  it("gives the editor its own full-width row above the chips at every width", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const row = /data-composer-row="[^"]*" class="([^"]*)"/.exec(markup)!;
    expect(row[1].split(" ")).toContain("flex-col");
    // no width condition: a wide window lays it out like a phone does
    expect(markup).not.toContain("@max-[30rem]/composer");
    const editor = /class="mention-editor ([^"]*)"/.exec(markup)!;
    expect(editor[1].split(" ")).toContain("w-full");
    // the editor comes first, then the footer with the chips and the actions
    const rowStart = markup.indexOf("data-composer-row");
    const editorAt = markup.indexOf('class="mention-editor', rowStart);
    const footerAt = markup.indexOf("data-composer-footer", rowStart);
    expect(editorAt).toBeGreaterThan(rowStart);
    expect(footerAt).toBeGreaterThan(editorAt);
    expect(markup.indexOf("data-composer-actions")).toBeGreaterThan(footerAt);
    expect(markup.indexOf('aria-label="Attach a file"')).toBeGreaterThan(footerAt);
  });

  it("lets the message box grow to about 40% of the window before it scrolls", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const textarea = /<textarea[^>]*class="([^"]*)"/.exec(markup)!;
    expect(textarea[1].split(" ")).toContain("max-h-[max(9rem,40vh)]");
    expect(textarea[1]).not.toContain("max-h-[9rem]");
  });

  it("marks the message box so closing overlays can hand focus back to it", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).toMatch(/<textarea[^>]*data-message-box=""/);
  });

  it("keeps the composer inert until the deleted thread's replacement transcript arrives", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, awaitingThreadSnapshot: true } }));
    expect(markup).toMatch(/<textarea[^>]*disabled=""[^>]*aria-busy="true"/);
    expect(markup).not.toContain("Finish room setup");
  });
  it("offers trusted modes in the composer without requiring a Full bot default", () => {
    const fullBot = { ...bot, busy: false, approvalMode: "full" as const };
    expect(renderToStaticMarkup(createElement(ChatView, { bot: fullBot }))).not.toContain("Use bot’s Full access for this thread");
    window.ogb = { approvals: { setMode: vi.fn() } } as unknown as NonNullable<Window["ogb"]>;
    expect(renderToStaticMarkup(createElement(ChatView, { bot: fullBot }))).not.toContain("Use bot’s Full access for this thread");
    renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(fixture.approval?.trustedModesAvailable).toBe(true);
    fixture.approval!.onSelect("custom");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "bot", threadId: "selected", patch: { approvalMode: "custom" } });
    delete window.ogb;
  });

  it("explains provider safety errors without offering an ineffective Retry", () => {
    const markup = renderToStaticMarkup(createElement(ErrorRow, { message: "Blocked by our safety systems", onRetry: () => {} }));
    expect(markup).toContain("Full access controls tool approvals, not provider safety checks");
    expect(markup).not.toContain("<button");
    expect(renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout", onRetry: () => {} }))).toContain("<button");
  });
  it("draws Retry and the next action on the 28px control step", () => {
    const retry = renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout", onRetry: () => {} }));
    const action = renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout", action: { label: "Open", onClick: () => {} } }));
    for (const markup of [retry, action]) {
      expect(markup).toContain('class="ui-button ui-button-md ');
      expect(markup).not.toContain("text-[12.5px]");
    }
  });
  it("directs ChatGPT plan limits to usage settings rather than repeatedly retrying", () => {
    const markup = renderToStaticMarkup(createElement(ErrorRow, { message: "ChatGPT plan usage limit reached (subscription_sharing_usage_limit_exceeded)", onRetry: () => {} }));
    expect(markup).toContain("Manage usage");
    expect(markup).toContain("https://chatgpt.com/settings/usage");
    expect(markup).not.toContain(">Retry<");
  });
  it("opens a signed-out engine's failed turn with one sentence and the sign-in, the CLI's words under Details", () => {
    const claude = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available", authenticated: false },
      install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login", server: { package: "@anthropic-ai/claude-code" } },
      authentication: { method: "paste-code" },
      models: { default: "sonnet", options: [] },
    } as InstanceInfo;
    const markup = renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: "error: Not logged in · Please run /login", ok: false, setup: true }, engine: claude, onRetry: () => {} }));
    expect(markup).toContain(">Claude isn&#x27;t signed in yet. Sign in below, then send your message again.</span>");
    expect(markup).toContain("Sign in to Claude</button>");
    expect(markup).toMatch(/<summary[^>]*>Details<\/summary><p[^>]*>Not logged in · Please run \/login<\/p>/);
    expect(markup).not.toContain(">Retry<");
    // an update offer is not a sign-in: the row keeps the engine's words,
    // on a company-managed Claude too (chat cannot update it, so no offer
    // shows, but the row is still about the update, as the list says)
    const update = { name: "error: Claude Code 2.1.268 does not support this model", ok: false, setup: true, claudeUpdate: true };
    for (const engine of [claude, { ...claude, readOnly: true }]) {
      const row = renderToStaticMarkup(createElement(FailedTurnRow, { tool: update, engine }));
      expect(row).toContain(">Claude Code 2.1.268 does not support this model</span>");
      expect(row).not.toContain("isn&#x27;t signed in");
      expect(activityPreview(update, engine)).toBe("Claude Code 2.1.268 does not support this model");
    }
  });
  it("opens a failed turn with a technical cause on one plain line, the engine's words under Details", () => {
    const raw = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    const markup = renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: `error: ${raw}`, ok: false }, engine: undefined, onRetry: () => {} }));
    expect(markup).toContain(">The service is busy right now. Try again in a moment.</span>");
    expect(markup).toMatch(/<summary[^>]*>Details<\/summary><p[^>]*>API Error: 529/);
    expect(markup).toContain(" Retry</button>");
    // a cause already written for a person stays the headline, with nothing to expand
    const plain = renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: "error: no activity for 10 minutes — the turn was stopped", ok: false }, engine: undefined }));
    expect(plain).toContain(">no activity for 10 minutes — the turn was stopped</span>");
    expect(plain).not.toContain(">Details</summary>");
  });
  it("offers to update Claude Code for a too-old install, or hands over the command", () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true } } as InstanceInfo;
    const markup = renderToStaticMarkup(createElement(ErrorRow, {
      message: "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required.",
      onRetry: () => {},
      setupInstance: claude,
      claudeUpdateInstance: claude,
    }));
    expect(markup).toContain("Update Claude for me");
    expect(markup).toContain("I&#x27;ll do it myself");
    // the offer replaces the plain Retry until they pick a path
    expect(markup).not.toContain(">Retry<");
  });
  it("updates only a local Claude Code engine from chat", () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude" } as InstanceInfo;
    expect(claudeUpdateTarget(claude)).toBe(claude);
    expect(claudeUpdateTarget({ ...claude, readOnly: true })).toBeUndefined();
    expect(claudeUpdateTarget({ ...claude, driverKind: "codex" })).toBeUndefined();
    expect(claudeUpdateTarget(undefined)).toBeUndefined();
  });
  it("keeps Retry on the last failed turn after its digest, but never on an older turn", () => {
    const messages: Bot["messages"] = [
      { id: "ask", role: "user", kind: "text", at: 1, text: "Try the new model" },
      { id: "error", role: "bot", kind: "activity", at: 2, tool: { name: "error: outdated engine", ok: false } },
      { id: "digest", role: "bot", kind: "digest", at: 3, text: "no tool activity" },
    ];
    const render = () => renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
    expect(render()).toContain("Retry</button>");
    messages.push({ id: "next", role: "user", kind: "text", at: 4, text: "A different request" });
    expect(render()).not.toContain("Retry</button>");
  });
  it.each([false, true])("keeps recovery visible and outside tool folds when tool calls are %s", (showToolCalls) => {
    fixture.showToolCalls = showToolCalls;
    const explanation = "Automatic recovery: Qwen could not start. Trying Backup · fixture-model once in this thread.";
    const messages: Bot["messages"] = [
      { id: "read", role: "bot", kind: "activity", at: 1, tool: { name: "Read", ok: true } },
      { id: "edit", role: "bot", kind: "activity", at: 2, tool: { name: "Edit", ok: true } },
      { id: "recovery", role: "bot", kind: "activity", at: 3, tool: { name: `recovery: ${explanation}`, ok: true } },
      { id: "bash", role: "bot", kind: "activity", at: 4, tool: { name: "Bash", ok: true } },
      { id: "write", role: "bot", kind: "activity", at: 5, tool: { name: "Write", ok: true } },
    ];
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
      expect(markup).toContain('data-mid="recovery"><div role="status"');
      expect(markup).toContain(explanation);
      expect(markup).not.toContain(`recovery: ${explanation}`);
      expect(markup.match(/Automatic recovery:/g)).toHaveLength(1);
      if (!showToolCalls) expect(markup).not.toContain('data-testid="tool-activity"');
    } finally {
      fixture.showToolCalls = false;
    }
  });
  // A bot saved on a retired model runs another one; with Tool calls off
  // (the default) the notice saying so was dropped with the tool steps.
  it.each([false, true])("shows a model notice as a status row when tool calls are %s", (showToolCalls) => {
    fixture.showToolCalls = showToolCalls;
    const explanation = "OpenCode no longer offers opencode/x-preview-f-free, so this conversation uses opencode/big-pickle.";
    const messages: Bot["messages"] = [
      { id: "read", role: "bot", kind: "activity", at: 1, tool: { name: "Read", ok: true } },
      { id: "notice", role: "bot", kind: "activity", at: 2, tool: { name: `notice: ${explanation}`, ok: true } },
      { id: "bash", role: "bot", kind: "activity", at: 3, tool: { name: "Bash", ok: true } },
      { id: "reply", role: "bot", kind: "text", at: 4, text: "ok" },
    ];
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
      expect(markup).toContain('data-mid="notice"><div role="status"');
      expect(markup.match(/no longer offers/g)).toHaveLength(1);
      expect(markup).not.toContain(`notice: ${explanation}`);
      if (!showToolCalls) expect(markup).not.toContain('data-testid="tool-activity"');
    } finally {
      fixture.showToolCalls = false;
    }
  });

  it("offers the matching macOS Settings and relaunch actions only for a named CUA permission failure", () => {
    fixture.platform = "darwin";
    fixture.localMessage = "Screen Recording required";
    window.ogb = { platform: "darwin", permOpenSettings: vi.fn(), relaunch: vi.fn() } as unknown as NonNullable<Window["ogb"]>;
    const screen = renderToStaticMarkup(createElement(ErrorRow, {
      message: "CUA Driver is not ready for this computer — embedded host failed: Screen Recording required. Relaunch Hattera after granting any missing macOS permission.",
    }));
    expect(screen).toContain("Open Screen Recording Settings");
    expect(screen).toContain("Relaunch Hattera");
    expect(screen).not.toContain("Open Accessibility Settings");
    fixture.localMessage = "Accessibility required";
    const accessibility = renderToStaticMarkup(createElement(ErrorRow, {
      message: "CUA Driver is not ready for this computer — Accessibility required",
    }));
    expect(accessibility).toContain("Open Accessibility Settings");
    expect(accessibility).not.toContain("Open Screen Recording Settings");
    expect(renderToStaticMarkup(createElement(ErrorRow, {
      message: "CUA Driver is not ready for this computer — Screen Recording required",
    }))).not.toContain("Open Screen Recording Settings");
    expect(renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout" }))).not.toContain("Open Screen Recording Settings");
    fixture.localReasonCode = "remote-server";
    expect(renderToStaticMarkup(createElement(ErrorRow, { message: "CUA Driver is not ready for this computer — Screen Recording required" }))).not.toContain("Open Screen Recording Settings");
    fixture.localReasonCode = "cua-driver-unavailable";
    fixture.platform = "other";
    fixture.localMessage = "";
    delete window.ogb;
  });
  it.each([
    "شغّل الاختبارات\nThen run typecheck\nوبعدها ارفع الفرع",
    "שלום עולם\nThen run typecheck\nתודה רבה",
    `${"مرحبا\n".repeat(10)}Then run typecheck`,
  ])("applies per-line direction to the actual user text, including collapsed messages", (text) => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: {
      ...bot,
      messages: [{ id: "mixed-script", role: "user", kind: "text", at: 1, text }],
    } }));
    // unicode-bidi does not inherit: setting it on the bubble leaves this
    // inner text block LTR. Keep the class directly on the node with prose.
    expect(markup).toMatch(/<div class="chat-text[^"]*"[^>]*>(?:شغّل|שלום|مرحبا)/);
    expect(markup).not.toMatch(/class="[^"]*chat-text[^"\n]*bg-bubble-user/);
  });

  it("keeps the header one row at every width: the name truncates, the controls never wrap", () => {
    // F11: below 30rem (a tablet with the sidebar open, or a panel beside
    // the chat) the header used to wrap the panel button and More onto a
    // second line under the name. The header holds only the bot and two
    // buttons (UI-12), so the name takes what is left and truncates.
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
    expect(markup).toContain("@container/chathead");
    const header = markup.slice(markup.indexOf("data-hattera-chat-header"), markup.indexOf('role="log"'));
    expect(header).not.toMatch(/flex-wrap|basis-full/);
    const identity = /data-chathead-identity="[^"]*" class="([^"]*)"/.exec(markup)!;
    expect(identity[1].split(" ")).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
    const controls = /data-chathead-controls="[^"]*" class="([^"]*)"/.exec(markup)!;
    expect(controls[1].split(" ")).toContain("shrink-0");
    expect(header).toMatch(/class="[^"]*\btruncate\b[^"]*"[^>]*>Pepper</);
  });

  // UI-12: the header holds the bot's face, name and badge, the panel
  // button and More. Model, mode and context sit by the message box at
  // every width, so the phone needs no overflow toggle for them.
  it("keeps only the bot, the panel button and More in the header; the chips sit by the message box", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
    expect(markup).not.toContain("hattera-mobile-brand");
    const header = markup.slice(markup.indexOf("data-hattera-chat-header"), markup.indexOf('role="log"'));
    const identity = header.slice(header.indexOf("data-chathead-identity"), header.indexOf("data-chathead-controls"));
    expect(identity).toContain(">Pepper<");
    const controls = header.slice(header.indexOf("data-chathead-controls"));
    expect(controls).toContain("data-chathead-panel");
    expect(controls).toContain('data-testid="chat-more"');
    for (const gone of ["data-chathead-overflow", "data-chathead-chips", "data-test-model-control", 'data-testid="chat-usage-entry"', "data-test-approval-control", "data-chat-route"]) {
      expect(header).not.toContain(gone);
    }
    const pill = markup.slice(markup.indexOf("data-composer-footer"), markup.indexOf("data-composer-actions"));
    expect(pill).toContain("data-test-approval-control");
    expect(pill).toContain("data-test-model-control");
    expect(pill).toContain("data-context-chip");
    // mode, then model, then context: two clicks or fewer to change either
    expect(pill.indexOf("data-test-approval-control")).toBeLessThan(pill.indexOf("data-test-model-control"));
    expect(pill.indexOf("data-test-model-control")).toBeLessThan(pill.indexOf("data-context-chip"));
  });

  it("keeps the request route out of the main view; More opens it in Details, Advanced only", () => {
    fixture.menus = [];
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).not.toContain("data-chat-route");
    const more = fixture.menus.find((menu) => menu.ariaLabel === "More")!;
    const route = more.items.find((item) => item.key === "route") as unknown as { onSelect: () => void };
    expect(route).toBeDefined();
    fixture.dispatch.mockClear();
    route.onSelect();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "togglePanel", open: true, tab: "details" });
    fixture.advanced = false;
    fixture.menus = [];
    renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(fixture.menus.find((menu) => menu.ariaLabel === "More")!.items.map((item) => item.key)).not.toContain("route");
    fixture.advanced = true;
  });

  it("offers Show tool steps in More, saying whether they are shown (UI-13)", () => {
    for (const shown of [false, true]) {
      fixture.showToolCalls = shown;
      fixture.menus = [];
      renderToStaticMarkup(createElement(ChatView, { bot }));
      const item = fixture.menus.find((menu) => menu.ariaLabel === "More")!.items.find((entry) => entry.key === "toolSteps")!;
      expect(item).toMatchObject({ active: shown, disabled: false });
    }
    fixture.showToolCalls = false;
  });

  it("pins the Full access banner only while the conversation runs in Full access", () => {
    const full = { ...bot, busy: false, tasks: [{ ...bot.tasks![0]!, approvalMode: "full" as const }] };
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: full }));
    expect(markup).toContain("data-full-access-banner");
    expect(markup).toContain("Full access is on. Pepper will not ask before commands, edits, pushes or emails.");
    expect(markup).toContain("Switch back to Ask for approval");
    expect(renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }))).not.toContain("data-full-access-banner");
  });

  it("keeps the Chief of Staff badge on one line instead of stacking a word per line", () => {
    // #1871: the badge shrank with the name and wrapped "Chief / of / Staff",
    // taller than the header row.
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, chiefOfStaff: true } }));
    const badge = /<span title="Chief of Staff" class="([^"]*)"><svg[^>]*lucide-crown[^]*?<\/svg> <span class="([^"]*)">Chief of Staff<\/span>/.exec(markup)!;
    expect(badge[1].split(" ")).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
    // In a narrow column it folds to the crown, so the name keeps the room;
    // the label stays for screen readers and as the tooltip.
    expect(badge[2].split(" ")).toContain("@max-4xl/chathead:sr-only");
  });

  it("keeps the selected thread's model and permissions inside the composer pill", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup.match(/data-test-model-control/g)).toHaveLength(1);
    // in the pill's footer, under the message box
    expect(markup.indexOf("rounded-3xl bg-composer")).toBeGreaterThan(-1);
    for (const control of ["data-test-model-control", "data-test-approval-control"]) {
      expect(markup.indexOf(control)).toBeGreaterThan(markup.indexOf("<textarea"));
      expect(markup.indexOf(control)).toBeGreaterThan(markup.indexOf("data-composer-footer"));
      expect(markup.indexOf(control)).toBeLessThan(markup.indexOf("data-composer-actions"));
    }
    expect(markup).not.toContain('aria-label="Thread settings"');
    expect(fixture.model).toMatchObject({ threadId: "selected", menuDirection: "up", bot: { modelSelection: { model: "thread-model" } } });
    // the level stays changeable while a bot works; only busy is passed (5c9c9c7c)
    expect(fixture.approval).toMatchObject({ approvalMode: "ask", busy: false, trustedModesAvailable: false });
    fixture.approval!.onSelect("auto");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "bot", threadId: "selected", patch: { approvalMode: "auto" } });
  });

  it("keeps both controls hidden for remote clients", () => {
    window.ogb = { remoteClient: { active: true } } as NonNullable<Window["ogb"]>;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).not.toContain("data-test-model-control");
    expect(markup).not.toContain("data-test-approval-control");
    delete window.ogb;
  });

  it.each([true, false])("pins a place per conversation from the composer only in Advanced (advanced: %s)", (advanced) => {
    fixture.advanced = advanced;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const pill = markup.slice(markup.indexOf("data-composer-footer"), markup.indexOf("data-composer-actions"));
    expect(pill.match(/data-testid="place-chip"/g) ?? []).toHaveLength(advanced ? 1 : 0);
    // Nowhere else in the chat either: Simple follows the bot's Works on.
    expect(markup.includes("Where this conversation works")).toBe(advanced);
    fixture.advanced = true;
  });
});

// A polite live region on the whole transcript re-reads every change: the
// ticking "Thinking 3s", each activity label, every chip. The log stays a
// landmark people can browse, and one quiet status line speaks when a
// reply is done or an approval is waiting.
describe("screen reader announcements", () => {
  it("keeps the transcript log out of live announcements", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).toMatch(/role="log" aria-live="off" aria-label="Conversation with Pepper"/);
  });

  it("does not make the working label a second live region", async () => {
    const { TurnPresence } = await import("./TurnPresence");
    const markup = renderToStaticMarkup(createElement(TurnPresence, { avatar: null, visible: true, label: "Running a command", since: 1 }));
    expect(markup).toContain("Running a command");
    expect(markup).not.toMatch(/thinking-shimmer[^"]*" aria-live/);
  });

  it("renders one visually hidden status line for finished replies", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup.match(/data-testid="transcript-announcer"/g)).toHaveLength(1);
    expect(markup).toMatch(/<p role="status" aria-live="polite" aria-atomic="true" class="sr-only" data-testid="transcript-announcer">/);
  });
});

// On an OMB Cloud home a guest writes only in conversations it opened: in
// any other, one button starts its own instead of a send that fails.
describe("a guest's composer on a Cloud home", () => {
  it("offers a new conversation in one click, with no dialog", () => {
    const onNew = vi.fn();
    const markup = renderToStaticMarkup(createElement(NewConversationInstead, { onNew }));
    expect(markup).toContain("You can only write in conversations you started on this Cloud.");
    expect(markup).toContain(">New conversation<");
    expect(markup).not.toContain("<textarea");
    const tree = NewConversationInstead({ onNew }) as { props: { children: Array<{ type: string; props: { onClick?: () => void } }> } };
    tree.props.children.find((child) => child.type === "button")!.props.onClick!();
    expect(onNew).toHaveBeenCalledOnce();
  });

  it("takes the composer's place only where the device may not write", () => {
    fixture.canWrite = false;
    const refused = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(refused).toContain('data-testid="cloud-guest-composer"');
    expect(refused).not.toContain("<textarea");
    expect(refused).not.toContain('data-testid="citation-toolbar"');
    fixture.canWrite = true;
    const allowed = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(allowed).not.toContain('data-testid="cloud-guest-composer"');
    expect(allowed).toContain("<textarea");
    expect(allowed).toContain('data-testid="citation-toolbar"');
    fixture.canWrite = null;
  });
});
