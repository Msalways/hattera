// @vitest-environment happy-dom
// H-1: the one confirmation after a team import. It lists what the package
// suggests, sends nothing until Apply all, leaves the lead's option and every
// replacement unticked, and asks for the local warning before a lead on this
// computer moves to Approve for me.
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportSetupPlan } from "../../shared/import-setup";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/api")>(), api: fixture.api }));

const { ImportSetupDialog } = await import("./ImportSetupDialog");

const plan = (over: Partial<ImportSetupPlan> = {}): ImportSetupPlan => ({
  installId: "install-1",
  roles: [
    { botId: "forge", botName: "Forge", roleId: "builder", unknownRole: false, spineOff: false, alreadyBound: false, current: ["Otto"] },
    { botId: "verity", botName: "Verity", roleId: "verifier", unknownRole: false, spineOff: false, alreadyBound: false, current: [] },
  ],
  skills: [{ botId: "forge", botName: "Forge", names: ["delivery"] }],
  folders: [{ botId: "forge", botName: "Forge", folder: "slices/forge" }],
  lead: { botId: "atlas", botName: "Atlas", engineOffers: true, alreadyAtLeast: false, local: true },
  ...over,
});

async function mount(value: ImportSetupPlan, onDone = vi.fn()) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(ImportSetupDialog, { plan: value, teamName: "Factory", onDone })));
  return { container, onDone };
}
const button = (text: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === text)!;
const checkbox = (label: string) => [...document.querySelectorAll("label")].find((candidate) => candidate.textContent?.includes(label))!.querySelector("input")!;

beforeEach(() => {
  fixture.api.mockReset();
  document.body.innerHTML = "";
});

describe("the import's setup confirmation", () => {
  it("lists the suggestions, sends nothing on Skip, and leaves the options unticked", async () => {
    const { container, onDone } = await mount(plan());
    expect(container.textContent).toContain("Forge works as builder");
    expect(container.textContent).toContain("Forge: delivery");
    expect(container.textContent).toContain("Forge: slices/forge");
    expect(checkbox("Take over from Otto").checked).toBe(false);
    expect(checkbox("Put the lead, Atlas, on Approve for me").checked).toBe(false);
    await act(async () => button("Skip").click());
    expect(fixture.api).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("Apply all sends one confirmation with what the person chose; a local lead needs the warning first", async () => {
    fixture.api.mockResolvedValue({});
    const { onDone } = await mount(plan());
    await act(async () => checkbox("Take over from Otto").click());
    await act(async () => checkbox("Put the lead, Atlas, on Approve for me").click());
    const folder = document.querySelector<HTMLInputElement>("input:not([type=checkbox])")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(folder, "/work");
      folder.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Apply all").click());
    // The local warning is open; nothing was sent yet.
    expect(fixture.api).not.toHaveBeenCalled();
    await act(async () => button("OK").click());
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(fixture.api.mock.calls[0][0]).toBe("/api/teams/imports/install-1/setup");
    expect(JSON.parse(fixture.api.mock.calls[0][1].body)).toEqual({ replaceRoles: ["builder"], folder: "/work", leadApproveForMe: true, acknowledgeLocalAuto: true });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("does not offer Approve for me where the lead's model has no reviewer", async () => {
    await mount(plan({ lead: { botId: "atlas", botName: "Atlas", engineOffers: false, alreadyAtLeast: false, local: false } }));
    expect(checkbox("Put the lead, Atlas, on Approve for me").disabled).toBe(true);
    fixture.api.mockResolvedValue({});
    await act(async () => button("Apply all").click());
    expect(JSON.parse(fixture.api.mock.calls[0][1].body)).toEqual({});
  });
});
