// node-pty, loaded on first use through a dynamic require so esbuild never
// bundles it (scripts/bundle-server.mjs also lists it as external). The
// packaged app ships no node_modules: the module travels as a resource tree
// (resources/pty, staged by scripts/prepare-pty.mjs), the way the Data
// engine's DuckDB does. A module that cannot load never throws at import;
// the Terminal tab says it is unavailable instead.
//
// node-pty is an N-API addon, so one binary serves both the system Node of a
// checkout (`pnpm dev:server`) and Electron's own Node in the desktop app.
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type * as NodePty from "node-pty";

export type PtyModule = Pick<typeof NodePty, "spawn">;
export type Pty = NodePty.IPty;

/** The directory whose node_modules/node-pty holds the module: the packaged
 * resource tree or an explicit override. Null means the server's own
 * node_modules (a checkout). */
export function ptyDirectory(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OMB_PTY_DIR) return env.OMB_PTY_DIR;
  if (env.OMB_RESOURCES_PATH) {
    const staged = join(env.OMB_RESOURCES_PATH, "pty");
    if (existsSync(staged)) return staged;
  }
  return null;
}

/** On macOS node-pty starts every shell through its spawn-helper, the one
 * next to the pty.node it loads (build/Release before prebuilds). node-pty
 * 1.1.0's npm tarball ships that helper without its exec bit, so a checkout
 * or an npm install has a helper that cannot run and every spawn fails with
 * "posix_spawnp failed". The staged tree the desktop app ships already has
 * the bit (scripts/prepare-pty.mjs), so this changes nothing there; anywhere
 * else it sets the bit once, or says why the terminal cannot start. */
export function ensureSpawnHelper(packageDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  if (platform !== "darwin") return null;
  const helper = [join(packageDir, "build", "Release", "spawn-helper"), join(packageDir, "prebuilds", `darwin-${arch}`, "spawn-helper")]
    .find((candidate) => existsSync(candidate));
  if (!helper) return "node-pty's spawn-helper is missing";
  try {
    if ((statSync(helper).mode & 0o111) !== 0) return null;
    chmodSync(helper, 0o755);
    return null;
  } catch (error) {
    return `node-pty's spawn-helper is not executable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function loadPty(directory: string | null = ptyDirectory()): { ok: true; pty: PtyModule } | { ok: false; reason: string } {
  try {
    const require = createRequire(directory ? join(directory, "node_modules", "hattera-pty-anchor.js") : import.meta.url);
    const pty = require("node-pty") as PtyModule;
    if (typeof pty.spawn !== "function") return { ok: false, reason: "node-pty has no spawn function" };
    const helper = ensureSpawnHelper(dirname(require.resolve("node-pty/package.json")));
    if (helper) return { ok: false, reason: helper };
    return { ok: true, pty };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
