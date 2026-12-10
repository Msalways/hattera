// @vitest-environment happy-dom
import { createElement, StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import * as stubbedStore from "@/state/store";

type Status = "idle" | "loading" | "loaded" | "error";
const refreshSections = vi.hoisted(() => vi.fn(async () => {}));
const createGroup = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => ({
  sectionsStatus: "loaded" as string,
  sections: ["Delivery", "Personal"] as string[],
  bots: [{ id: "b1", name: "Atlas" }, { id: "b2", name: "Sage" }] as unknown[],
  groups: [] as unknown[],
}));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: storeState, dispatch: vi.fn() }),
  useTeamsApi: () => ({ refreshSections, createGroup }),
}));
vi.mock("./BotPickerList", () => ({
  BotPickerList: ({ bots, picked, onToggle }: { bots: { id: string; name: string }[]; picked: Set<string>; onToggle: (id: string) => void }) =>
    createElement("div", null, bots.map((bot) => createElement("button", {
      key: bot.id, type: "button", role: "checkbox", "aria-label": bot.name, "aria-checked": picked.has(bot.id), onClick: () => onToggle(bot.id),
    }))),
}));

const { NewRoomDialog } = await import("./NewRoomDialog");

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn<() => void>();
const render = (status: Status = "loaded", sections: string[] = ["Delivery", "Personal"]) => {
  storeState.sectionsStatus = status;
  storeState.sections = sections;
  flushSync(() => root.render(createElement(NewRoomDialog, { onClose })));
};
const click = (label: string) => flushSync(() => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click());
const submit = () => flushSync(() => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
const text = () => document.body.textContent ?? "";
const select = () => document.querySelector<HTMLSelectElement>("select")!;
const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); };

beforeEach(() => {
  refreshSections.mockClear();
  createGroup.mockReset();
  onClose.mockReset();
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("New room dialog: team list states", () => {
  it("requests the team list when it has not been fetched and shows Loading, not an empty list", () => {
    render("idle", []);
    expect(refreshSections).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Loading teams…");
    expect(text()).not.toContain("No teams yet");
    expect(select().disabled).toBe(true);
  });

  it("shows the loading state without a second request while one is in flight", () => {
    render("loading", []);
    expect(refreshSections).not.toHaveBeenCalled();
    expect(text()).toContain("Loading teams…");
  });

  it("shows the empty state only once the list has loaded with no teams", () => {
    render("loaded", []);
    expect(text()).toContain("No teams yet");
    expect(text()).not.toContain("Loading teams…");
    expect(select().disabled).toBe(false);
  });

  it("shows a failure with a Retry that requests the list again", () => {
    render("error", []);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t load teams.");
    expect(text()).not.toContain("No teams yet");
    flushSync(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click());
    expect(refreshSections).toHaveBeenCalledTimes(1);
  });

  it("lists the loaded teams", () => {
    render("loaded");
    expect([...select().options].map((o) => o.textContent)).toEqual(["No team", "Delivery", "Personal"]);
  });
});

describe("New room dialog: under StrictMode", () => {
  const renderStrict = () => {
    storeState.sectionsStatus = "loaded"; storeState.sections = ["Delivery"];
    flushSync(() => root.render(createElement(StrictMode, null, createElement(NewRoomDialog, { onClose }))));
  };

  it("shows the inline error and keeps the entries when the create fails", async () => {
    renderStrict();
    createGroup.mockResolvedValue({ ok: false, error: "Could not reach the server" });
    click("Atlas");
    submit();
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t create the room: Could not reach the server");
    expect(document.querySelector('[aria-label="Atlas"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  });

  it("closes the dialog when the create succeeds", async () => {
    renderStrict();
    createGroup.mockResolvedValue({ ok: true, groupId: "g" });
    click("Atlas");
    submit();
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("New room dialog: submit", () => {
  beforeEach(() => render("loaded"));

  it("focuses the member choice on an invalid submit and shows the error", () => {
    submit();
    const members = document.querySelector<HTMLElement>('[role="group"]')!;
    expect(document.activeElement).toBe(members);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Choose at least one bot.");
    expect(createGroup).not.toHaveBeenCalled();
  });

  it("shows a pending state, blocks a second submit, and closes only after success", async () => {
    let finish!: (value: unknown) => void;
    createGroup.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    click("Atlas");
    submit();
    expect(createGroup).toHaveBeenCalledWith({ memberIds: ["b1"], name: undefined, section: undefined });
    expect(document.querySelector('button[type="submit"]')?.textContent).toBe("Creating…");
    expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    submit();
    expect(createGroup).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    finish({ ok: true, groupId: "g" });
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays open on failure with an inline error, a retry hint and every entry kept", async () => {
    createGroup.mockResolvedValue({ ok: false, error: "Could not reach the server" });
    const name = document.querySelector<HTMLInputElement>("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Launch");
    flushSync(() => name.dispatchEvent(new Event("input", { bubbles: true })));
    flushSync(() => { select().value = "Delivery"; select().dispatchEvent(new Event("change", { bubbles: true })); });
    click("Atlas");
    click("Sage");
    submit();
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    const alert = [...document.querySelectorAll('[role="alert"]')].map((el) => el.textContent).join(" ");
    expect(alert).toContain("Couldn’t create the room: Could not reach the server");
    expect(alert).toContain("try again");
    expect(document.querySelector<HTMLInputElement>("input")!.value).toBe("Launch");
    expect(select().value).toBe("Delivery");
    expect(document.querySelector('[aria-label="Atlas"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector('[aria-label="Sage"]')!.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    // A second attempt goes through with the same entries.
    createGroup.mockResolvedValue({ ok: true, groupId: "g" });
    submit();
    await flush();
    expect(createGroup).toHaveBeenLastCalledWith({ memberIds: ["b1", "b2"], name: "Launch", section: "Delivery" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
