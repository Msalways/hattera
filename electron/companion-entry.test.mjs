// The packaged/built/source ladder for the sidecar's entry point. The case
// that used to be missing is the third rung: a dev checkout where nobody has
// run `pnpm build:companion`, which is most dev checkouts.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { COMPANION_NAMES, companionEnvironment, resolveCompanionEntry } from "./companion-entry.mjs";

const RESOURCES = path.join("/tmp", "resources");
const APP = path.join("/tmp", "app");
const PACKAGED = path.join(RESOURCES, "companion", "index.js");
const BUILT = path.join(APP, "dist-companion", "index.js");
const SOURCE = path.join(APP, "companion", "src", "index.ts");

const resolve = (isPackaged, present) =>
  resolveCompanionEntry({
    isPackaged,
    resourcesPath: RESOURCES,
    appPath: APP,
    exists: (candidate) => present.includes(candidate),
  });

describe("companion entry resolution", () => {
  it("packaged: only the staged resource counts", () => {
    expect(resolve(true, [PACKAGED, BUILT, SOURCE])).toEqual({ entry: PACKAGED, execArgv: [] });
    // sources exist on a dev machine running a packaged build; they are not runnable resources
    expect(resolve(true, [BUILT, SOURCE])).toBeNull();
  });

  it("dev: prefers the compiled output when someone has built it", () => {
    expect(resolve(false, [BUILT, SOURCE])).toEqual({ entry: BUILT, execArgv: [] });
  });

  it("dev: falls back to the TypeScript source, with type stripping", () => {
    expect(resolve(false, [SOURCE])).toEqual({
      entry: SOURCE,
      execArgv: ["--experimental-strip-types"],
    });
  });

  it("dev: a checkout with neither is a null, not a spawn error", () => {
    expect(resolve(false, [])).toBeNull();
  });
});

describe("companionEnvironment", () => {
  it("passes on the names on its list and what the app says, and nothing a launching shell exported", () => {
    const source = { PATH: "/bin", HOME: "/home/o", HTTPS_PROXY: "http://proxy", OMB_COMPANION_DIR: "/c", GITHUB_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "k", OMB_COMPANION_HOSTED_URL: "https://stale" };
    expect(companionEnvironment({ OMB_PORT: "8799", OMB_COMPANION_HOSTED_URL: undefined }, source)).toEqual({ PATH: "/bin", HOME: "/home/o", HTTPS_PROXY: "http://proxy", OMB_COMPANION_DIR: "/c", OMB_PORT: "8799" });
  });

  it("has every setting the companion reads, on the list or said by the app", () => {
    const folder = fileURLToPath(new URL("../companion/src/", import.meta.url));
    const read = readdirSync(folder).filter((name) => name.endsWith(".ts")).flatMap((name) => [...readFileSync(path.join(folder, name), "utf8").matchAll(/process\.env\.([A-Z_]+)/g)].map((match) => match[1]));
    const said = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
    expect(read.length).toBeGreaterThan(5);
    expect([...new Set(read)].filter((name) => !COMPANION_NAMES.includes(name) && !said.includes(`${name}: `))).toEqual([]);
  });
});
