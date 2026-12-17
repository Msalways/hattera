// P2-14 (phase-2 open point 6): the keep-awake switch is off by default, and
// where nothing can hold the machine awake the row says so and offers no
// switch.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import { KeepAwakeSwitch } from "./KeepAwakeRow";

beforeEach(() => setLocale("en"));

const render = (props: Partial<Parameters<typeof KeepAwakeSwitch>[0]> = {}) =>
  renderToStaticMarkup(createElement(KeepAwakeSwitch, { on: false, available: true, saving: false, error: "", onToggle: () => undefined, ...props }));

describe("keep awake while runs are active", () => {
  it("offers a switch, off by default, when a helper exists", () => {
    const html = render();
    expect(html).toContain("Keep awake while runs are active");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/);
    expect(html).toContain('aria-label="Keep this computer awake while runs are active"');
    expect(html).not.toContain("Not available here");
  });

  it("shows it on when the owner turned it on", () => {
    expect(render({ on: true })).toContain('aria-checked="true"');
  });

  it("says not available here, with no switch, when no helper exists", () => {
    const html = render({ available: false, on: true });
    expect(html).toContain("Not available here");
    expect(html).not.toContain("aria-checked");
  });

  it("shows a failed change", () => {
    expect(render({ error: "Couldn't change keep awake." })).toContain('role="alert"');
  });
});
