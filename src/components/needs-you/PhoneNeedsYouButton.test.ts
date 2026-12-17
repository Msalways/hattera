// @vitest-environment happy-dom
// The needs-you count in a phone's one-row header (UI-61): the tray's own
// count, a tap opens the tray, and nothing at all while nothing waits.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAppStore, StateSourceContext } from "@/state/app-store";
import { initialState, reducer } from "@/state/store";
import type { NeedsYouBotItem } from "../../../shared/api/needs-you";
import { PhoneNeedsYouButton } from "./PhoneNeedsYouButton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (id: string, extra: Partial<NeedsYouBotItem> = {}): NeedsYouBotItem => ({
  id, kind: "approval", botId: "pepper", where: { threadId: "t" }, link: "/bot/pepper/thread/t",
  createdAt: 1, mode: "both", blocking: true, durable: false, read: "new", requestId: id, ...extra,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const render = (needsYou: NeedsYouBotItem[]) => act(async () => root.render(
  createElement(StateSourceContext.Provider, { value: createAppStore(reducer, { ...initialState, needsYou }) }, createElement(PhoneNeedsYouButton))));

describe("PhoneNeedsYouButton", () => {
  it("shows the tray's count on a phone only, and opens the tray", async () => {
    await render([item("a"), item("b"), item("c", { read: "later" })]);
    const button = host.querySelector<HTMLButtonElement>("[data-phone-needs-you]")!;
    expect(button.getAttribute("aria-label")).toBe("Needs you: 2 waiting");
    expect(button.textContent).toBe("2");
    expect(button.className).toContain("md:hidden");
    let opened = 0;
    const onOpen = () => { opened++; };
    window.addEventListener("hattera:open-needs-you", onOpen);
    await act(async () => button.click());
    window.removeEventListener("hattera:open-needs-you", onOpen);
    expect(opened).toBe(1);
  });

  it("is not there while nothing waits", async () => {
    await render([item("a", { read: "later" })]);
    expect(host.querySelector("[data-phone-needs-you]")).toBeNull();
  });
});
