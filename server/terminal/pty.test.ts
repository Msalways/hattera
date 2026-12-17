// K4: where node-pty is loaded from, and its macOS spawn-helper's exec bit.
// The modules here are fakes written to a temp folder: nothing native loads
// and no shell starts.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureSpawnHelper, loadPty, ptyDirectory } from "./pty.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omb-pty-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fakePackage(dir: string, source: string) {
  const pkg = join(dir, "node_modules", "node-pty");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "node-pty", version: "1.1.0", main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), source);
  // On macOS node-pty needs its spawn-helper beside the binary.
  mkdirSync(join(pkg, "prebuilds", `darwin-${process.arch}`), { recursive: true });
  writeFileSync(join(pkg, "prebuilds", `darwin-${process.arch}`, "spawn-helper"), "");
  return pkg;
}

describe("where node-pty comes from", () => {
  it("is the explicit override, else the desktop app's staged resources, else this checkout", () => {
    expect(ptyDirectory({ OMB_PTY_DIR: "/opt/pty" })).toBe("/opt/pty");
    mkdirSync(join(root, "pty"));
    expect(ptyDirectory({ OMB_RESOURCES_PATH: root })).toBe(join(root, "pty"));
    expect(ptyDirectory({ OMB_RESOURCES_PATH: join(root, "nothing-staged") })).toBeNull();
    expect(ptyDirectory({})).toBeNull();
  });

  it("loads the staged module, and says why when it cannot", () => {
    fakePackage(root, "exports.spawn = () => 'fake';");
    const loaded = loadPty(root);
    expect(loaded.ok).toBe(true);
    const broken = mkdtempSync(join(tmpdir(), "omb-pty-broken-"));
    try {
      fakePackage(broken, "throw new Error('pty.node was built for another platform');");
      expect(loadPty(broken)).toMatchObject({ ok: false, reason: expect.stringContaining("another platform") });
      expect(loadPty(join(broken, "missing"))).toMatchObject({ ok: false });
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });
});

describe("node-pty's spawn-helper on macOS", () => {
  // These two read POSIX mode bits back from disk, which a Windows filesystem
  // does not keep (chmod there only toggles read-only); the helper only exists
  // on macOS, where they run.
  it.skipIf(process.platform === "win32")("is made executable when the install left it 0644, and left alone otherwise", () => {
    const pkg = join(root, "pkg");
    const prebuilt = join(pkg, "prebuilds", "darwin-arm64");
    mkdirSync(prebuilt, { recursive: true });
    const helper = join(prebuilt, "spawn-helper");
    writeFileSync(helper, "");
    chmodSync(helper, 0o644);
    expect(ensureSpawnHelper(pkg, "darwin", "arm64")).toBeNull();
    expect(statSync(helper).mode & 0o777).toBe(0o755);
    expect(ensureSpawnHelper(pkg, "darwin", "arm64")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("prefers a helper node-gyp built, as node-pty itself does", () => {
    const pkg = join(root, "pkg");
    const built = join(pkg, "build", "Release");
    mkdirSync(built, { recursive: true });
    writeFileSync(join(built, "spawn-helper"), "");
    chmodSync(join(built, "spawn-helper"), 0o644);
    expect(ensureSpawnHelper(pkg, "darwin", "x64")).toBeNull();
    expect(statSync(join(built, "spawn-helper")).mode & 0o111).not.toBe(0);
  });

  it("says when there is none, and is not needed elsewhere", () => {
    expect(ensureSpawnHelper(join(root, "empty"), "darwin", "arm64")).toBe("node-pty's spawn-helper is missing");
    expect(ensureSpawnHelper(join(root, "empty"), "linux", "x64")).toBeNull();
    expect(ensureSpawnHelper(join(root, "empty"), "win32", "x64")).toBeNull();
  });
});
