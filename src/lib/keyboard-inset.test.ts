// C11: the keyboard inset the app shell pads its bottom by.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { keyboardInset, trackKeyboardInset } from "./keyboard-inset";

describe("keyboard inset", () => {
  it("is the part of the layout viewport the keyboard covers (iOS: the keyboard overlays the page)", () => {
    expect(keyboardInset(844, { height: 508, offsetTop: 0 })).toBe(336);
    // the page panned up to keep the caret in view: what is left below
    expect(keyboardInset(844, { height: 508, offsetTop: 120 })).toBe(216);
  });

  it("is 0 where the keyboard resizes the page, or there is no keyboard", () => {
    expect(keyboardInset(508, { height: 508, offsetTop: 0 })).toBe(0);
    expect(keyboardInset(844, { height: 843.5, offsetTop: 0 })).toBe(0);
    expect(keyboardInset(844, null)).toBe(0);
  });

  it("publishes the inset as a CSS variable and follows the visual viewport", () => {
    const listeners = new Map<string, () => void>();
    const visual = { height: 844, offsetTop: 0, addEventListener: (type: string, fn: () => void) => listeners.set(type, fn), removeEventListener: (type: string) => listeners.delete(type) };
    const props = new Map<string, string>();
    const win = { innerHeight: 844, visualViewport: visual, document: { documentElement: { style: {
      setProperty: (name: string, value: string) => props.set(name, value),
      removeProperty: (name: string) => props.delete(name),
    } } } } as unknown as Window;
    const stop = trackKeyboardInset(win);
    expect(props.get("--keyboard-inset")).toBe("0px");
    visual.height = 500;
    listeners.get("resize")!();
    expect(props.get("--keyboard-inset")).toBe("344px");
    stop();
    expect(listeners.size).toBe(0);
    expect(props.has("--keyboard-inset")).toBe(false);
  });

  it("lets the page reach under the notch and home bar, and lets the keyboard resize it", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    const viewport = /<meta name="viewport" content="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(viewport.split(/,\s*/)).toEqual(expect.arrayContaining(["viewport-fit=cover", "interactive-widget=resizes-content"]));
  });

  it("pads the app shell by the safe areas, and its bottom by the keyboard when that is taller", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const rule = /\[data-app-shell\] \{([^}]*)\}/.exec(css)?.[1] ?? "";
    for (const side of ["top", "right", "left"]) expect(rule).toContain(`env(safe-area-inset-${side})`);
    expect(rule).toContain("max(env(safe-area-inset-bottom), var(--keyboard-inset, 0px))");
  });
});
