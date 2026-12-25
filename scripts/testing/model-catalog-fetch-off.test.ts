// A script outside `pnpm test` that boots a Hattera server (a smoke, a
// verification fixture, a demo container) sets OMB_DISABLE_MODEL_CATALOG_FETCH=1
// as the test setup does (server/testing/setup.ts), so it never reaches
// models.dev: the bundled catalog is enough. Scripts that start their server
// through control-hattera.ts (launchVerificationServer or
// verificationServerEnvironment) get it from there.
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPTS = join(ROOT, "scripts");

/** Text that shows a script starts a server: its entry by path, an Electron
 * utility process, the packaged app under smoke. */
const BOOTS = [
  /["'`/]server\/index\.(ts|js)["'`]/,
  /"server", "index\.ts"/,
  /dist-server\/(index|hattera)\.js["'`]/,
  /desktop-entry\.mjs["'`]/,
  /utilityProcess\.fork\(/,
  /OMB_SMOKE_EXECUTABLE/,
];
const SETS_IT = /OMB_DISABLE_MODEL_CATALOG_FETCH|launchVerificationServer|verificationServerEnvironment/;

/** Scripts that name a server entry without starting one, and why. */
const NOT_BOOTING: Record<string, string> = {
  "scripts/bundle-server.mjs": "builds dist-server",
  "scripts/build-npm-package.mjs": "packs dist-server",
  "scripts/verify-hattera-e2e.ts": "hands the built entry (OMB_VERIFY_SERVER_ENTRY) to the control-hattera fixtures, which set it",
  "scripts/verify-linux-package.mjs": "checks the package's files exist",
  "scripts/run-linux-package-smoke.mjs": "runs scripts/smoke-linux-package.mjs, which sets it for the app",
  "scripts/check-server-starts.mjs": "reads the files that name a server entry; it starts nothing",
  "scripts/ci-scope.mjs": "picks the tests a change touches; it names the server entry to find tests that spawn one",
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "fixtures" ? [] : files(path);
    return [".ts", ".mjs", ".cjs", ".js"].includes(extname(entry.name)) && !/\.test\.|\.node-test\./.test(entry.name) ? [path] : [];
  });
}

describe("server-starting scripts outside pnpm test", () => {
  it("turn off Hattera's own models.dev fetch", () => {
    const missing = files(SCRIPTS).flatMap((path) => {
      const name = relative(ROOT, path).split("\\").join("/");
      const text = readFileSync(path, "utf8");
      if (!BOOTS.some((pattern) => pattern.test(text)) || name in NOT_BOOTING) return [];
      return SETS_IT.test(text) ? [] : [name];
    });
    expect(missing, "set OMB_DISABLE_MODEL_CATALOG_FETCH=1 in the server's environment").toEqual([]);
  });

  it("lists only scripts that exist and do name a server entry", () => {
    for (const name of Object.keys(NOT_BOOTING)) {
      expect(BOOTS.some((pattern) => pattern.test(readFileSync(join(ROOT, name), "utf8"))), name).toBe(true);
    }
  });
});
