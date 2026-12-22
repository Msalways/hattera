import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { pendingAtExit, release, removeAtExit } from "./exit-cleanup.ts";

const MODULE = pathToFileURL(join(import.meta.dirname, "exit-cleanup.ts")).href;

/** Run `body` in a fresh node process that has the module as `cleanup`. */
const runChild = (body: string) => spawnSync(process.execPath, ["--input-type=module", "-e", `
  const cleanup = await import(${JSON.stringify(MODULE)});
  ${body}
`], { encoding: "utf8" });

describe("removeAtExit", () => {
  it("removes what is still listed when the process exits, and keeps what was released", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-exit-cleanup-"));
    const folder = join(root, "omb-mcp-x");
    const socket = join(root, "perm.sock");
    const kept = join(root, "kept");
    mkdirSync(folder);
    writeFileSync(join(folder, "mcp.json"), "{}");
    writeFileSync(socket, "");
    mkdirSync(kept);

    const child = runChild(`
      cleanup.removeAtExit(${JSON.stringify(folder)});
      cleanup.removeAtExit(${JSON.stringify(socket)});
      cleanup.removeAtExit(${JSON.stringify(kept)});
      cleanup.release(${JSON.stringify(kept)});
      process.exit(0);
    `);

    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(socket)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  it("forgets a path once its owner releases it", () => {
    const path = join(tmpdir(), "omb-exit-cleanup-released");
    removeAtExit(path);
    expect(pendingAtExit()).toContain(path);
    release(path);
    expect(pendingAtExit()).not.toContain(path);
  });
});
