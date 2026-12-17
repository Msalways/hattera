// K4: staging node-pty for the desktop app. Fake package trees, except the
// macOS case, which stages the real installed node-pty's darwin prebuilds
// (file copies and a Mach-O check only; nothing is loaded or run).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installedPty, nativeFiles, pinnedPtyVersion, stagePty, targetsFor, verifyPtyTree } from "./prepare-pty.mjs";

const PIN = "1.1.0";
const temporaryDirectories = [];

function temporary(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function write(file, content = "x") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A repository root pinning node-pty, and a node-pty package for one target. */
function fakeInstall({ version = PIN, platform = "linux", arch = "x64", extra = [] } = {}) {
  const root = temporary("omb-pty-root-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "node-pty": PIN } }));
  const source = path.join(root, "node_modules", "node-pty");
  write(path.join(source, "package.json"), JSON.stringify({ name: "node-pty", version }));
  write(path.join(source, "LICENSE"));
  write(path.join(source, "lib", "index.js"), "module.exports = {};");
  write(path.join(source, "lib", "index.js.map"));
  write(path.join(source, "lib", "unixTerminal.test.js"));
  write(path.join(source, "src", "unix", "pty.cc"));
  for (const file of [...nativeFiles(platform, arch), ...extra]) write(path.join(source, file));
  return { root, source };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("the pin", () => {
  it("is an exact version in this repository's package.json", () => {
    expect(pinnedPtyVersion(path.join(import.meta.dirname, ".."))).toMatch(/^\d+\.\d+\.\d+$/);
    const root = temporary("omb-pty-pin-");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "node-pty": "^1.1.0" } }));
    expect(() => pinnedPtyVersion(root)).toThrow(/exact/);
  });
});

describe("electron-builder", () => {
  const yml = fs.readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");

  it("ships each platform's staged tree as resources/pty/node_modules", () => {
    const entries = [...yml.matchAll(/from: (dist-native\/pty\/[^\n]+)\n\s+to: ([^\n]+)/g)].map((m) => [m[1], m[2]]);
    expect(entries.map(([from]) => from).sort()).toEqual([
      "dist-native/pty/darwin-${arch}/node_modules",
      "dist-native/pty/linux-x64/node_modules",
      "dist-native/pty/win32-x64/node_modules",
    ]);
    for (const [, to] of entries) expect(to).toBe("pty/node_modules");
  });

  it("never rebuilds native modules from node_modules", () => {
    expect(yml).toMatch(/^npmRebuild: false$/m);
  });
});

describe("staging", () => {
  it("stages Linux's node-gyp build: package.json, lib without tests or maps, and build/Release only", async () => {
    const { root, source } = fakeInstall();
    const stage = path.join(root, "dist-native", "pty");
    const [tree] = await stagePty({ root, source, stage, targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null });
    const pkg = path.join(tree, "node_modules", "node-pty");
    expect(fs.existsSync(path.join(pkg, "build", "Release", "pty.node"))).toBe(true);
    expect(fs.existsSync(path.join(pkg, "lib", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(pkg, "lib", "index.js.map"))).toBe(false);
    expect(fs.existsSync(path.join(pkg, "lib", "unixTerminal.test.js"))).toBe(false);
    expect(fs.existsSync(path.join(pkg, "src"))).toBe(false);
  });

  it("stages one Windows target's prebuilds with ConPTY, without debug symbols or the other arch", async () => {
    const { root, source } = fakeInstall({ platform: "win32", arch: "x64", extra: ["prebuilds/win32-x64/pty.pdb", ...nativeFiles("win32", "arm64")] });
    const [tree] = await stagePty({ root, source, stage: path.join(root, "stage"), targets: [{ platform: "win32", arch: "x64" }], sign: false, log: null });
    const prebuilds = path.join(tree, "node_modules", "node-pty", "prebuilds");
    expect(fs.readdirSync(prebuilds)).toEqual(["win32-x64"]);
    expect(fs.existsSync(path.join(prebuilds, "win32-x64", "conpty", "conpty.dll"))).toBe(true);
    expect(fs.existsSync(path.join(prebuilds, "win32-x64", "pty.pdb"))).toBe(false);
  });

  it("says how to get Linux's build when node-gyp never made it", async () => {
    const { root, source } = fakeInstall();
    fs.rmSync(path.join(source, "build"), { recursive: true });
    await expect(stagePty({ root, source, stage: path.join(root, "stage"), targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null }))
      .rejects.toThrow(/python3, make and a C\+\+ compiler/);
  });

  it("refuses a version other than the pin", async () => {
    const { root, source } = fakeInstall({ version: "1.0.0" });
    await expect(stagePty({ root, source, stage: path.join(root, "stage"), targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null }))
      .rejects.toThrow(/pins 1\.1\.0/);
  });

  it("verifies a tree holds every native file it needs", async () => {
    const { root, source } = fakeInstall();
    const [tree] = await stagePty({ root, source, stage: path.join(root, "stage"), targets: [{ platform: "linux", arch: "x64" }], sign: false, log: null });
    fs.rmSync(path.join(tree, "node_modules", "node-pty", "build", "Release", "pty.node"));
    await expect(verifyPtyTree(tree, "linux", "x64", PIN)).rejects.toThrow(/missing/);
  });

  it.runIf(process.platform === "darwin")("stages macOS's real prebuilds per arch, with an executable spawn-helper", async () => {
    const repo = path.join(import.meta.dirname, "..");
    const source = installedPty(repo);
    expect(source).not.toBeNull();
    const stage = temporary("omb-pty-stage-");
    const trees = await stagePty({ root: repo, source, stage, targets: [{ platform: "darwin", arch: "arm64" }, { platform: "darwin", arch: "x64" }], sign: false, log: null });
    for (const [tree, arch] of [[trees[0], "arm64"], [trees[1], "x64"]]) {
      const helper = path.join(tree, "node_modules", "node-pty", "prebuilds", `darwin-${arch}`, "spawn-helper");
      expect(fs.statSync(helper).mode & 0o777).toBe(0o755);
      expect(fs.readdirSync(path.join(tree, "node_modules", "node-pty", "prebuilds"))).toEqual([`darwin-${arch}`]);
    }
  });
});

describe("targets", () => {
  it("are both Mac arches, the Linux host's arch, and x64 for Windows", () => {
    expect(targetsFor("darwin", {}, "arm64")).toEqual([{ platform: "darwin", arch: "arm64" }, { platform: "darwin", arch: "x64" }]);
    expect(targetsFor("linux", {}, "arm64")).toEqual([{ platform: "linux", arch: "arm64" }]);
    expect(targetsFor("win32", {}, "arm64")).toEqual([{ platform: "win32", arch: "x64" }]);
    expect(() => targetsFor("linux", {}, "ia32")).toThrow(/Unsupported/);
  });
});
