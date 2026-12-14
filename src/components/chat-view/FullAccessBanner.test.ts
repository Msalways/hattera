// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { FullAccessBanner } = await import("./FullAccessBanner");

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function mount(props: Parameters<typeof FullAccessBanner>[0]) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(createElement(FullAccessBanner, props)));
  return host;
}

describe("the Full access banner", () => {
  it("says what Full access means in plain words and offers one way back", () => {
    const onSwitchBack = vi.fn();
    const host = mount({ botName: "Pepper", previous: "edits", onSwitchBack });
    const banner = host.querySelector("[data-full-access-banner]")!;
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.textContent).toContain("Full access is on. Pepper will not ask before commands, edits, pushes or emails.");
    const button = banner.querySelector("button")!;
    expect(button.textContent).toBe("Switch back to Auto-accept edits");
    act(() => button.click());
    expect(onSwitchBack).toHaveBeenCalledWith("edits");
  });

  it("uses the calm warning tokens, never a glow or a fixed colour", () => {
    const host = mount({ botName: "Pepper", previous: "ask", onSwitchBack: vi.fn() });
    const className = host.querySelector("[data-full-access-banner]")!.className;
    expect(className).toContain("bg-warning/10");
    expect(className).not.toMatch(/#[0-9a-f]{3,8}|shadow/i);
  });

  it("keeps the words but no button where the mode cannot be changed from here", () => {
    const host = mount({ botName: "Pepper", previous: "ask" });
    expect(host.textContent).toContain("Full access is on.");
    expect(host.querySelector("button")).toBeNull();
  });
});
