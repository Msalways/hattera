import { createElement, isValidElement, Children, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ModelChoiceNotice } from "./ModelChoiceNotice";
import { threadModelRouted } from "../../shared/thread-model";

type Node = ReactElement<{ children?: ReactNode; onClick?: () => void }>;
const nodes = (value: ReactNode): Node[] => isValidElement(value)
  ? [value as Node, ...Children.toArray((value as Node).props.children).flatMap(nodes)] : [];

describe("ModelChoiceNotice", () => {
  it("says the bot has no model yet and offers the choice", () => {
    const onChoose = vi.fn();
    const tree = ModelChoiceNotice({ botName: "Undecided", onChoose });
    const markup = renderToStaticMarkup(createElement(() => tree));
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Undecided has no model yet, so it cannot answer.");
    expect(markup).toContain(">Choose a model</button>");
    nodes(tree).find((node) => node.type === "button")!.props.onClick!();
    expect(onChoose).toHaveBeenCalledOnce();
  });

  it("shows above a chat's composer while its bot has no model, opening its Model settings, unless model routing picks the conversation's model", () => {
    const chat = readFileSync(new URL("./chat-view/ChatViewDock.tsx", import.meta.url), "utf8");
    expect(chat).toContain("modelChoiceNeeded(bot.modelSelection) && !threadModelRouted(profile, bot.threadId) && (");
    expect(chat).toContain('dispatch({ type: "toggleSettings", open: true, section: "model", botId: bot.id })');
  });

  it("does not appear for a conversation whose model the router picks (A6): the server marks it on the thread", () => {
    const bot = { tasks: [{ threadId: "routed", modelRouting: "pending" }, { threadId: "picked", modelRouting: "router" }, { threadId: "plain" }] };
    expect(threadModelRouted(bot, "routed")).toBe(true);
    expect(threadModelRouted(bot, "picked")).toBe(true);
    // Spine off, or the lead, which keeps its own model: no routing on the thread.
    expect(threadModelRouted(bot, "plain")).toBe(false);
    expect(threadModelRouted({}, "routed")).toBe(false);
  });
});
