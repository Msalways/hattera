// What a helper sees: text inside the asking bot's folder, and nothing else.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { lookAt, secretPath, type LookFolder } from "./look.ts";

let root: string, outside: string, folder: LookFolder;
beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omb-look-")));
  root = join(base, "work");
  outside = join(base, "outside");
  for (const path of [root, outside, join(root, "src"), join(root, "private")]) mkdirSync(path);
  writeFileSync(join(root, "src", "a.ts"), "one\nconst Price = 1;\nthree\n");
  writeFileSync(join(root, "src", "b.md"), "the price is right\n");
  writeFileSync(join(root, ".env"), "PRICE_KEY=hidden-value\n");
  writeFileSync(join(root, "private", "notes.txt"), "price of secrets\n");
  writeFileSync(join(outside, "far.txt"), "price far away\n");
  symlinkSync(join(outside, "far.txt"), join(root, "src", "link.txt"));
  folder = { path: root, secret: [join(root, "private")] };
});

describe("lookAt", () => {
  it("reads a file with line numbers, in parts", async () => {
    expect(await lookAt(folder, { read: "src/a.ts" })).toContain("2: const Price = 1;");
    const part = await lookAt(folder, { read: "src/a.ts", from: 2, lines: 1 });
    expect(part).toContain("lines 2 to 2 of 4; ask again with from 3");
    expect(part).not.toContain("three");
  });

  it("searches words in any case, within a folder or a kind of file", async () => {
    const all = await lookAt(folder, { search: "PRICE" });
    expect(all).toContain("src/a.ts:2: const Price = 1;");
    expect(all).toContain("src/b.md:1:");
    expect(await lookAt(folder, { search: "price", in: "*.md" })).not.toContain("a.ts");
    expect(await lookAt(folder, { search: "nowhere to be found" })).toContain("nothing found");
  });

  it("leads nowhere outside the folder", async () => {
    for (const read of ["../outside/far.txt", join(outside, "far.txt"), "src/link.txt"]) {
      const said = await lookAt(folder, { read });
      expect(said, read).toContain("outside the folder");
      expect(said, read).not.toContain("far away");
    }
    expect(await lookAt(folder, { search: "price" })).not.toContain("far away");
  });

  it("does not read, find or list what may hold keys", async () => {
    for (const read of [".env", "private/notes.txt"]) expect(await lookAt(folder, { read }), read).toContain("it is not read");
    const found = await lookAt(folder, { search: "price" });
    expect(found).not.toContain("hidden-value");
    expect(found).not.toContain("price of secrets");
    expect(await lookAt(folder, { list: "." })).not.toContain(".env");
  });

  it("knows such a place by any way it is written", async () => {
    symlinkSync(join(root, "private"), join(outside, "keys"), process.platform === "win32" ? "junction" : "dir");
    const linked = { ...folder, secret: [join(outside, "keys"), join(outside, "never-made")] };
    expect(await lookAt(linked, { read: "private/notes.txt" })).toContain("it is not read");
    expect(await lookAt(linked, { search: "price" })).not.toContain("price of secrets");
  });

  it("names a key by its file, and leaves an example alone", () => {
    for (const path of [".env", "app/.env.local", "certs/server.pem", ".git/config", "home/.ssh/known_hosts", "id_ed25519"]) expect(secretPath(path), path).toBe(true);
    for (const path of [".env.example", "src/environment.ts", "docs/keys.md"]) expect(secretPath(path), path).toBe(false);
  });

  it("says why there is nothing to see", async () => {
    writeFileSync(join(root, "image.bin"), Buffer.from([1, 0, 2]));
    expect(await lookAt(folder, { read: "image.bin" })).toContain("not text");
    expect(await lookAt(folder, { read: "gone.ts" })).toContain("there is no gone.ts");
    expect(await lookAt(folder, { read: "src" })).toContain("is a folder");
    expect(await lookAt(null, { list: "." })).toContain("no folder");
  });
});
