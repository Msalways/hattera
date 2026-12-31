// Vitest setup — every test file gets a throwaway home directory so
// DATA_DIR (~/.openmausbot) never touches the real one. os.homedir()
// reads HOME (POSIX) / USERPROFILE (Windows) at call time, and this file
// runs before any test module imports server/config.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { afterAll, afterEach, expect } from "vitest";

import { removeTempDir } from "./cleanup.ts";
import { sealedPath } from "./sealed-path.ts";
import { installFakeSecurity, pathWithFakeSecurity } from "./fake-security.ts";
import { installServerStartGuard } from "./server-start-guard.ts";
import { useTempDir } from "./temp-env.ts";

// First of all: nothing below, and no test, starts a Hattera server, the
// desktop app or a browser on a person's own computer.
installServerStartGuard(expect.getState().testPath);

// A worker thread that a test starts from source uses Node's own TypeScript
// support, which runs as WebAssembly. After 1000 calls from WebAssembly to
// JavaScript, V8 swaps in a compiled wrapper for them, and Node 24 can crash
// the whole process when it frees that wrapper again ("Check failed:
// jit_page.has_value()"). Never reach that count: it only makes calls faster.
setFlagsFromString("--wasm-wrapper-tiering-budget=1000000000");

// Everything this test file puts in a temp folder, its home included, goes
// into one folder of its own, removed when the file ends, whether or not
// each test cleans up after itself. os.tmpdir() reads TMPDIR (TEMP, TMP on
// Windows) on every call, and child processes inherit them, so this covers
// both. It is set before anything else asks for a temp folder (sealed-path.ts
// makes its mirrors lazily, below).
//
// On macOS that folder is made in /tmp, not the per-user temp folder:
// /var/folders/.../T/ is about 49 bytes, and tests and the servers they start
// bind Unix sockets under tmpdir() and under the home, which macOS caps at
// 103 bytes (server/vps-ssh.ts makes the same choice). mkdtemp makes it
// readable by this user only.
const tempRoot = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "omb-"));
const restoreTempDir = useTempDir(tempRoot);
const home = mkdtempSync(join(tmpdir(), "omb-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
// A test copy never reads the owner's macOS keychain: the temporary HOME above
// makes every server this test starts a copy (server/test-copy.ts). The fake
// `security` first on PATH catches anything that still tries, in this process
// and every child that inherits PATH, and fails the file below.
const fakeSecurity = installFakeSecurity(home);
const fakePath = pathWithFakeSecurity(fakeSecurity, process.env.PATH);
if (fakePath !== undefined) process.env.PATH = fakePath;
// OMB_DATA_DIR is an intentional production override, but tests must never
// let it escape the throwaway home they are about to delete.
delete process.env.OMB_DATA_DIR;
delete process.env.HATTERA_DATA_DIR;
delete process.env.HATTERA_COMPANION_DIR;
// Do not let a developer's Hermes global config path leak into per-test homes.
delete process.env.HERMES_HOME;
// OpenCode's models catalog file (its prices) resolves from these: without
// them it sits in the throwaway home, never the developer's own cache.
delete process.env.XDG_CACHE_HOME;
delete process.env.OPENCODE_MODELS_PATH;
// OpenCode's config (its folder rules and the owner's own model prices)
// resolves from these: without them it is read from the throwaway home and
// a test's own fixtures, never the developer's own config.
delete process.env.XDG_CONFIG_HOME;
delete process.env.OPENCODE_CONFIG;
delete process.env.OPENCODE_CONFIG_DIR;
delete process.env.OPENCODE_CONFIG_CONTENT;
// No test reaches models.dev: a server a test starts reads the bundled
// catalog. Tests of the refresh inject their own fetch and policy.
process.env.OMB_DISABLE_MODEL_CATALOG_FETCH = "1";
// The companion keeps its paired devices in its own directory, and resolves
// it from homedir() the same way — so the redirect above already covers it.
// Named explicitly all the same: the device tests delete this directory
// wholesale, and "it is safe because of a line in another file" is not the
// footing that delete should stand on.
process.env.OMB_COMPANION_DIR = join(home, ".openmausbot-companion");

// No test runs an engine CLI installed on this computer, whatever engine an
// instance's default config names: the PATH this run and every server it
// starts inherit holds none (sealed-path.ts), and engine discovery keeps to
// that PATH and the throwaway home instead of also scanning the machine-wide
// install folders. Engines run only as the fakes in server/testing.
process.env.PATH = sealedPath(process.env.PATH);
process.env.OMB_TEST_SEALED_PATH = "1";
delete process.env.OMB_EXTRA_PATH;

// Product code follows navigator.language, which makes English assertions
// depend on the developer or CI host locale. Keep the shared default stable;
// dedicated i18n tests explicitly select every translated pack they exercise.
Object.defineProperty(globalThis.navigator, "language", { value: "en", configurable: true });

// SQLite keeps the database file open for the lifetime of its handle.
// Windows will not remove a directory containing an open database, so close
// the per-test handle before the next test resets its throwaway data dir.
const { closeMessageDb } = await import("../message-db.ts");
afterEach(closeMessageDb);

// Windows holds a directory that is a live process's cwd, and a just-killed
// CLI lets go a beat after the kill call returns — see removeTempDir.
afterAll(async () => {
  closeMessageDb();
  try {
    fakeSecurity?.assertNeverCalled("This test file");
  } finally {
    // The next test file, if it shares this process, makes its folder from
    // the real temp folder again, not inside this one being removed.
    restoreTempDir();
    await removeTempDir(tempRoot);
  }
});
