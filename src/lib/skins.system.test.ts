// @vitest-environment happy-dom
// F9: "Match system" follows the computer's light or dark mode, now and as it
// changes, and a single picked skin stays put whatever the system does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySkin, applySkinChoice, followSystemScheme, readSkin, readSkinChoice, resolveSkin, SYSTEM_SKINS } from "./skins";

let dark = false;
const listeners = new Set<() => void>();
beforeEach(() => {
  localStorage.clear();
  dark = false;
  listeners.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    get matches() { return dark; },
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
});
afterEach(() => vi.unstubAllGlobals());
const switchSystem = (toDark: boolean) => {
  dark = toDark;
  for (const listener of listeners) listener();
};

describe("Match system", () => {
  it("resolves to the light or the dark skin of the pair", () => {
    expect(resolveSkin("system", false)).toBe(SYSTEM_SKINS.light);
    expect(resolveSkin("system", true)).toBe(SYSTEM_SKINS.dark);
    expect(resolveSkin("linen", true)).toBe("linen");
  });

  it("is remembered as the choice and stamps the skin for the system's mode", () => {
    dark = true;
    applySkinChoice("system");
    expect(readSkinChoice()).toBe("system");
    expect(document.documentElement.dataset.skin).toBe(SYSTEM_SKINS.dark);
    expect(readSkin()).toBe(SYSTEM_SKINS.dark);
  });

  it("follows the system as it switches, while the choice is Match system", () => {
    applySkinChoice("system");
    const stop = followSystemScheme();
    switchSystem(true);
    expect(document.documentElement.dataset.skin).toBe(SYSTEM_SKINS.dark);
    switchSystem(false);
    expect(document.documentElement.dataset.skin).toBe(SYSTEM_SKINS.light);
    // a picked skin stays put
    applySkin("linen");
    switchSystem(true);
    expect(document.documentElement.dataset.skin).toBe("linen");
    stop();
  });
});
