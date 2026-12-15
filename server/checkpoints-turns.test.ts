// Kept turns (SV-04): a settled turn's two ends stay reachable for the
// Changes tab's diff and for Undo, which restores a file only while it is
// still exactly what the turn left.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { CHECKPOINTS_DIR, captureTurn, checkTurnFiles, dropTurn, GC_EVERY_COMMITS, release, restoreTurnFile, snapshot, turnFileDiff } from "./checkpoints.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await removeTempDir(dir);
});
let seq = 0;
function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), "omb-ckpt-turn-"));
  scratch.push(cwd);
  return { bot: `ckpt-turn-bot-${++seq}`, cwd };
}

/** One turn: snapshot, the turn's edits, then the capture the digest takes. */
async function turn(bot: string, cwd: string, key: string, edit: () => void) {
  const before = await snapshot(bot, cwd, `turn ${key}`, undefined, { pin: key });
  expect(before).toMatch(/^[0-9a-f]{40}$/);
  edit();
  const kept = await captureTurn(bot, cwd, before!, key);
  await release(bot, cwd, key);
  return kept!;
}

describe("kept turns", () => {
  it("lists a turn's files with counts and gives each file's unified diff", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "app.ts"), "const a = 1;\nconst b = 2;\n");
    writeFileSync(join(cwd, "old.md"), "bye\n");
    const kept = await turn(bot, cwd, "t1", () => {
      writeFileSync(join(cwd, "app.ts"), "const a = 1;\nconst b = 3;\nconst c = 4;\n");
      writeFileSync(join(cwd, "new.txt"), "hello\n");
      unlinkSync(join(cwd, "old.md"));
      writeFileSync(join(cwd, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
    });
    expect(kept.files).toEqual(expect.arrayContaining([
      { path: "app.ts", status: "changed", added: 2, removed: 1, binary: false },
      { path: "new.txt", status: "added", added: 1, removed: 0, binary: false },
      { path: "old.md", status: "deleted", added: 0, removed: 1, binary: false },
      { path: "blob.bin", status: "added", added: 0, removed: 0, binary: true },
    ]));
    const diff = await turnFileDiff(bot, cwd, kept, "app.ts");
    expect(diff?.binary).toBe(false);
    expect(diff?.diff).toContain("@@ -1,2 +1,3 @@");
    expect(diff?.diff).toContain("-const b = 2;");
    expect(diff?.diff).toContain("+const c = 4;");
    expect((await turnFileDiff(bot, cwd, kept, "blob.bin"))?.binary).toBe(true);
  });

  it("keeps a turn's diff through later snapshots and their collection, until dropped", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "one\n");
    const kept = await turn(bot, cwd, "kept", () => writeFileSync(join(cwd, "a.txt"), "two\n"));
    for (let i = 0; i < GC_EVERY_COMMITS + 1; i += 1) {
      writeFileSync(join(cwd, "churn.txt"), `churn ${i}`);
      await turn(bot, cwd, `churn-${i}`, () => {});
    }
    expect((await turnFileDiff(bot, cwd, kept, "a.txt"))?.diff).toContain("+two");
    const shadow = join(CHECKPOINTS_DIR, bot, createHash("sha256").update(realpathSync(cwd)).digest("hex").slice(0, 16), ".git");
    const refs = () => execFileSync("git", ["--git-dir", shadow, "for-each-ref", "--format=%(refname)", "refs/omb-turns/"], { encoding: "utf8" }).split("\n").filter(Boolean);
    const held = refs().length;
    await dropTurn(bot, cwd, "kept");
    expect(refs()).toHaveLength(held - 2);
  });

  it("undoes a change a shell command made, as the snapshot captured it", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "run.sh"), "echo one\n");
    chmodSync(join(cwd, "run.sh"), 0o755);
    const kept = await turn(bot, cwd, "shell", () => {
      execFileSync("sh", ["-c", "printf 'echo two\\n' > run.sh && printf 'made\\n' > made.txt"], { cwd });
    });
    expect(kept.files.map((file) => file.path).sort()).toEqual(["made.txt", "run.sh"]);
    expect(await restoreTurnFile(bot, cwd, kept, "run.sh")).toEqual({ status: "restored" });
    expect(readFileSync(join(cwd, "run.sh"), "utf8")).toBe("echo one\n");
    // Windows has no execute bit to keep: stat reports 0o666 for every file.
    if (process.platform !== "win32") expect(statSync(join(cwd, "run.sh")).mode & 0o111).not.toBe(0);
    expect(await restoreTurnFile(bot, cwd, kept, "made.txt")).toEqual({ status: "restored" });
    expect(existsSync(join(cwd, "made.txt"))).toBe(false);
  });

  it("refuses to undo a file that changed since the turn, and touches nothing", async () => {
    const { bot, cwd } = workspace();
    writeFileSync(join(cwd, "a.txt"), "before\n");
    const kept = await turn(bot, cwd, "t", () => writeFileSync(join(cwd, "a.txt"), "by the turn\n"));
    writeFileSync(join(cwd, "a.txt"), "by the person later\n");
    expect(await checkTurnFiles(bot, cwd, kept, ["a.txt"])).toEqual(new Map([["a.txt", "changed"]]));
    expect(await restoreTurnFile(bot, cwd, kept, "a.txt")).toEqual({ status: "changed" });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("by the person later\n");
    // A deleted file brought back by someone else is a change too.
    const gone = await turn(bot, cwd, "t2", () => unlinkSync(join(cwd, "a.txt")));
    writeFileSync(join(cwd, "a.txt"), "recreated\n");
    expect(await restoreTurnFile(bot, cwd, gone, "a.txt")).toEqual({ status: "changed" });
  });

  it("never writes outside the folder or through a link", async () => {
    const { bot, cwd } = workspace();
    const outside = mkdtempSync(join(tmpdir(), "omb-ckpt-outside-"));
    scratch.push(outside);
    mkdirSync(join(cwd, "sub"));
    writeFileSync(join(cwd, "sub", "f.txt"), "one\n");
    const kept = await turn(bot, cwd, "t", () => writeFileSync(join(cwd, "sub", "f.txt"), "two\n"));
    for (const path of ["../escape.txt", "/etc/hosts", ".git/config"]) {
      expect((await restoreTurnFile(bot, cwd, kept, path)).status).toBe("unavailable");
    }
    // The folder swapped for a link out after the turn: refused.
    execFileSync("mv", [join(cwd, "sub"), join(outside, "sub")]);
    symlinkSync(join(outside, "sub"), join(cwd, "sub"));
    expect((await restoreTurnFile(bot, cwd, kept, "sub/f.txt")).status).toBe("unavailable");
    expect(readFileSync(join(outside, "sub", "f.txt"), "utf8")).toBe("two\n");
  });
});
