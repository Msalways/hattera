// Settings, Permissions and safety: every bot's always allowed tools and
// saved commands in one list (ui-plan 3.9), with Remove only.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { allowedByBot, AlwaysAllowedList } from "./AlwaysAllowedSettings";

beforeEach(() => setLocale("en"));

const rule = (id: string, botId: string, command: string) => ({ id, botId, command, cwd: "/work/app", providerInstanceId: "engine-a" });
const bots = [
  { id: "pepper", name: "Pepper", alwaysAllow: ["Read", "Grep"], tasks: [
    { threadId: "t1", title: "Cart fix", alwaysAllow: ["Read", "Bash(pnpm test)"] },
    { threadId: "t2", title: "Inherits", alwaysAllow: undefined },
    { threadId: "t3", title: "Narrower", alwaysAllow: ["Read"] },
  ] },
  { id: "scout", name: "Scout", alwaysAllow: [] },
  { id: "quiet", name: "Quiet" },
];
const noop = { onRemoveTool: () => undefined, onRemoveThreadTool: () => undefined, onRemoveCommand: () => undefined, onRemoveAnswer: () => undefined };

describe("always allowed, for every bot", () => {
  it("groups tools and commands per bot, skips bots with none and rules of deleted bots", () => {
    const rules = [rule("r1", "scout", "pnpm test"), rule("r2", "gone", "rm -rf build"), rule("r3", "pepper", "git status")];
    expect(allowedByBot(bots, rules)).toEqual([
      { id: "pepper", name: "Pepper", tools: ["Read", "Grep"], commands: [rules[2]], answers: [],
        threads: [{ threadId: "t1", title: "Cart fix", list: ["Read", "Bash(pnpm test)"], extra: ["Bash(pnpm test)"] }] },
      { id: "scout", name: "Scout", tools: [], threads: [], commands: [rules[0]], answers: [] },
    ]);
    expect(allowedByBot(bots.slice(1), [])).toEqual([]);
  });

  it("lists each entry with its own Remove, and offers nothing that adds", () => {
    const html = renderToStaticMarkup(createElement(AlwaysAllowedList, {
      entries: allowedByBot(bots, [rule("r1", "scout", "pnpm test")]), readable: true, busy: false, ...noop,
    }));
    expect(html.match(/data-always-allowed-tool/g)).toHaveLength(2);
    expect(html.match(/data-always-allowed-command/g)).toHaveLength(1);
    expect(html).toContain("in /work/app");
    expect(html.match(/data-always-allowed-thread="t1"/g)).toHaveLength(1);
    expect(html).toContain("only in Cart fix");
    expect(html).toContain('aria-label="Remove Bash(pnpm test) from what the conversation Cart fix may always do"');
    expect(html).toContain('aria-label="Remove Read from what Pepper may always do"');
    expect(html).toContain('aria-label="Remove the saved command pnpm test from Scout"');
    expect(html).not.toMatch(/<input|Add/);
    expect(html).not.toContain("Asks every time");
    const asks = renderToStaticMarkup(createElement(AlwaysAllowedList, {
      entries: allowedByBot(bots, [{ ...rule("r1", "scout", "pnpm test"), alwaysAsks: true }]), readable: true, busy: false, ...noop,
    }));
    expect(asks).toContain("Asks every time: it reaches a folder Hattera protects, or where it reaches cannot be told.");
    expect(asks).toContain('aria-label="Remove the saved command pnpm test from Scout"');
  });

  it("lists a lasting answer with its button's words, conversation and time; one the agent keeps has no Remove", () => {
    const answer = { id: "k1", botId: "scout", threadId: "t9", conversation: "Release", covers: { kind: "tool", tool: "WebFetch" }, lasts: "conversation",
      tool: "WebFetch", summary: "https://example.com", givenAt: Date.UTC(2026, 11, 25), heldBy: "hattera", applies: true } as const;
    const agents = { ...answer, id: "k2", conversation: null, covers: { kind: "agent", label: "Allow everything" }, lasts: "agent", heldBy: "agent" } as const;
    const html = renderToStaticMarkup(createElement(AlwaysAllowedList, {
      entries: allowedByBot(bots, [], [answer, agents]).filter((entry) => entry.id === "scout"), readable: true, busy: false, ...noop,
    }));
    expect(html).toContain("Always allow: every use of WebFetch (in this conversation)");
    expect(html).toContain(`in Release, ${new Date(answer.givenAt).toLocaleString()}`);
    expect(html).toContain("Always allow: Allow everything (kept by the agent)");
    expect(html).toContain("in a deleted conversation");
    expect(html).toContain("Hattera cannot remove it.");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("No longer applies");
    const stale = renderToStaticMarkup(createElement(AlwaysAllowedList, {
      entries: allowedByBot(bots, [], [{ ...answer, applies: false }]).filter((entry) => entry.id === "scout"), readable: true, busy: false, ...noop,
    }));
    expect(stale).toContain("No longer applies: the file or folder it was given for is gone or is another one now.");
    expect(stale.match(/<button/g)).toHaveLength(1);
  });

  it("says when nothing is always allowed, and when saved commands could not be read", () => {
    const empty = renderToStaticMarkup(createElement(AlwaysAllowedList, { entries: [], readable: false, busy: false, ...noop }));
    // unreadable is not the same as nothing
    expect(empty).not.toContain("Nothing is always allowed.");
    expect(empty).toContain('role="alert"');
    const none = (extra: object) => renderToStaticMarkup(createElement(AlwaysAllowedList, { entries: [], readable: true, busy: false, ...noop, ...extra }));
    expect(none({})).toContain("Nothing is always allowed.");
    expect(none({ answersReadable: false })).not.toContain("Nothing is always allowed.");
    // an agent may hold what this list does not know
    expect(none({ agentsMayKeep: true })).not.toContain("Nothing is always allowed.");
    expect(none({ agentsMayKeep: true })).toContain("agents that can keep permissions themselves");
  });
});
