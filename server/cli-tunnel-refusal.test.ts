// `serve --tunnel` without an account refuses before it serves anything. Apart
// from cli.test.ts, whose tests serve: this one starts nothing, so it runs on
// a person's computer too, under a preload that could not listen if it tried
// (server/testing/cannot-serve.mjs).
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const CANNOT_SERVE = new URL("./testing/cannot-serve.mjs", import.meta.url).href;

it.skipIf(process.platform === "win32")("serve --tunnel refuses without an account and says what to do; no local-only fallback", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-cli-tunnel-none-"));
  const port = 21000 + Math.floor(Math.random() * 9000);
  const child = spawn(process.execPath, ["--import", CANNOT_SERVE, "--experimental-strip-types", join(SERVER_DIR, "hattera.ts"),
    "serve", "--tunnel", "--port", String(port), "--data-dir", join(home, "data")], {
    cwd: join(SERVER_DIR, ".."), env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home }, stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr?.on("data", (chunk) => (err += String(chunk)));
  try {
    expect(await new Promise((done) => child.once("close", done))).toBe(1);
    expect(err).toContain("run `hattera login` first");
    let dead = false;
    try {
      await fetch(`http://127.0.0.1:${port}/api/health`);
    } catch {
      dead = true;
    }
    expect(dead).toBe(true);
  } finally {
    await removeTempDir(home);
  }
}, 30_000);
