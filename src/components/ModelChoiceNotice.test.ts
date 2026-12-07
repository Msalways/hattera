import { createElement, isValidElement, Children, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ModelChoiceNotice } from "./ModelChoiceNotice";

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

  it("shows above a chat's composer while its bot has no model, opening its Model settings", () => {
    const chat = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");
    expect(chat).toContain("modelChoiceNeeded(bot.modelSelection) && (");
    expect(chat).toContain('dispatch({ type: "toggleSettings", open: true, section: "model", botId: bot.id })');
  });
});
