// Where the UI tooling finds the Chrome for Testing that `agent-browser install`
// unpacked. On Windows that is the real profile folder, not the tools directory.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { installedChrome, windowsProfileChrome } from "./control-hattera-ui.ts";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function homeWithChrome(layout: string): { home: string; chrome: string } {
  const home = mkdtempSync(join(tmpdir(), "omb-ui-chrome-"));
  made.push(home);
  const chrome = join(home, ".agent-browser", "browsers", "chrome-150.0.1", layout);
  mkdirSync(join(chrome, ".."), { recursive: true });
  writeFileSync(chrome, "");
  return { home, chrome };
}

describe("finding Chrome for Testing", () => {
  it("finds it under a tools directory's .agent-browser", () => {
    const { home, chrome } = homeWithChrome("chrome-linux64/chrome");
    expect(installedChrome(home, "linux")).toBe(chrome);
  });

  it("on Windows, looks in the profile folder agent-browser installs to", () => {
    const { home, chrome } = homeWithChrome("chrome-win64/chrome.exe");
    expect(windowsProfileChrome({ USERPROFILE: home }, "win32")).toBe(chrome);
  });

  it("never looks outside the tools directory on other platforms", () => {
    const { home } = homeWithChrome("chrome-linux64/chrome");
    expect(windowsProfileChrome({ USERPROFILE: home }, "linux")).toBeNull();
  });
});
