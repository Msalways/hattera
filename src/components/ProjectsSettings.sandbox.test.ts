// The project page's sandbox switch: what it says it does, what it sends,
// and that a machine without a sandbox cannot switch it on.
// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import type { ComponentSandbox, SandboxView } from "../../shared/projects";
import { SandboxSetting } from "./ProjectsSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function shown(sandbox: ComponentSandbox, machine: SandboxView | null) {
  const host = document.createElement("div");
  const onSave = vi.fn();
  await act(async () => createRoot(host).render(createElement(SandboxSetting, { sandbox, machine, busy: false, onSave })));
  return { host, text: host.textContent ?? "", box: host.querySelector<HTMLInputElement>("input[type=checkbox]")!, select: host.querySelector("select"), onSave };
}
const HAS: SandboxView = { available: true, openNetwork: true };

describe("a project's sandbox switch", () => {
  it("is off, says what it does, and sends the whole setting", async () => {
    const { text, box, select, onSave } = await shown({ on: false, setupNetwork: "none", readable: [] }, HAS);
    expect(text).toContain("change files only in that work copy");
    expect([box.checked, box.disabled, select]).toEqual([false, false, null]);
    await act(async () => box.click());
    expect(onSave).toHaveBeenCalledWith({ on: true, setupNetwork: "none", readable: [] });
  });

  it("offers the setup's network once on, and says that a list of addresses is not possible", async () => {
    const { text, select, onSave } = await shown({ on: true, setupNetwork: "none", readable: [] }, HAS);
    expect(text).toContain("A list of allowed addresses is not possible yet.");
    expect([...select!.options].map((option) => [option.value, option.disabled])).toEqual([["none", false], ["open", false]]);
    select!.value = "open";
    await act(async () => select!.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onSave).toHaveBeenCalledWith({ on: true, setupNetwork: "open", readable: [] });
  });

  it("names what does not work, and sends the folders the owner opens, one a line", async () => {
    const { host, onSave, text } = await shown({ on: true, setupNetwork: "none", readable: ["/data/a b"] }, HAS);
    expect(text).toContain("Listing processes: ps, pgrep, lsof");
    const area = host.querySelector("textarea")!;
    const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "Save folders")!;
    expect([area.value, save.disabled]).toEqual(["/data/a b", true]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "/data/a b\n\n ~/fixtures \n");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => save.click());
    expect(onSave).toHaveBeenCalledWith({ on: true, setupNetwork: "none", readable: ["/data/a b", "~/fixtures"] });
  });

  it("cannot be switched on where there is none, with the reason; one that is on says every run is refused and can be switched off", async () => {
    const none: SandboxView = { available: false, reason: "bubblewrap (bwrap) is not installed on this machine" };
    const off = await shown({ on: false, setupNetwork: "none", readable: [] }, none);
    expect(off.box.disabled).toBe(true);
    expect(off.text).toContain("Not available on this machine: bubblewrap (bwrap) is not installed on this machine.");
    const on = await shown({ on: true, setupNetwork: "none", readable: [] }, none);
    expect(on.box.disabled).toBe(false);
    expect(on.text).toContain("are refused");
    expect((await shown({ on: false, setupNetwork: "none", readable: [] }, null)).box.disabled).toBe(true);
    const noOpen = await shown({ on: true, setupNetwork: "none", readable: [] }, { available: true, openNetwork: false });
    expect(noOpen.select!.options[1]!.disabled).toBe(true);
  });
});
