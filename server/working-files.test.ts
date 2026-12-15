// C14: the "@" list's files come from the conversation's working folder and
// never from outside it: a query that climbs out is refused, a link that
// points out is left out, and git's ignore rules hold in a git folder.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { fuzzyPathScore, rankPaths } from "../shared/fuzzy-path.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { conversationWorkingFolder, listWorkingFiles, workingFilesQueryRefusal } from "./working-files.ts";

const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await removeTempDir(dir);
});
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
const write = (root: string, path: string, text = "x") => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const paths = async (folder: string, query = "", limit?: number) => {
  const listing = await listWorkingFiles(folder, query, limit ? { limit } : {});
  if (!listing.ok) throw new Error(listing.reason);
  return listing.files.map((file) => file.path);
};
/** git with nothing from the person's own setup. */
const git = (cwd: string, ...args: string[]) => {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
  execFileSync("git", args, { cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
};

describe("a conversation's working folder", () => {
  it("is its pin, then the configured folder, then its private folder", () => {
    expect(conversationWorkingFolder({ pinned: "/work/pinned", configured: "/work/project", privateFolder: "/data/t1" })).toBe("/work/pinned");
    expect(conversationWorkingFolder({ pinned: undefined, configured: "/work/project", privateFolder: "/data/t1" })).toBe("/work/project");
    expect(conversationWorkingFolder({ pinned: undefined, configured: undefined, privateFolder: "/data/t1" })).toBe("/data/t1");
  });

  it("is none when pinned to the engine's own default, or when nothing names one", () => {
    expect(conversationWorkingFolder({ pinned: null, configured: "/work/project", privateFolder: "/data/t1" })).toBeNull();
    expect(conversationWorkingFolder({ pinned: undefined, configured: undefined })).toBeNull();
  });
});

describe("the files query", () => {
  it("is refused when it names a parent folder or an absolute path", () => {
    for (const query of ["..", "../", "../secret", "src/../../etc", "a\\..\\b", "/etc/passwd", "\\\\server\\share", "C:\\Windows", "c:/x", "~/notes"]) {
      expect(workingFilesQueryRefusal(query), query).toBe("only files inside the working folder are listed");
    }
  });

  it("is refused with a control character or past its length", () => {
    expect(workingFilesQueryRefusal("a\0b")).toMatch(/control character/);
    expect(workingFilesQueryRefusal("a\nb")).toMatch(/control character/);
    expect(workingFilesQueryRefusal("x".repeat(257))).toMatch(/too long/);
  });

  it("takes ordinary parts of a path, dots in names included", () => {
    for (const query of ["", "readme", "src/comp", ".env.example", "a..b", "v1.2/notes"]) {
      expect(workingFilesQueryRefusal(query), query).toBeNull();
    }
  });
});

describe("fuzzy path matching", () => {
  it("matches characters in order and refuses the rest", () => {
    expect(fuzzyPathScore("src/components/Composer.tsx", "cmpsr")).not.toBeNull();
    expect(fuzzyPathScore("src/components/Composer.tsx", "zzz")).toBeNull();
    expect(fuzzyPathScore("src/components/Composer.tsx", "rsoc")).toBeNull();
  });

  it("ranks a file-name match above a match spread across folders", () => {
    const ranked = rankPaths(["composer/notes/readme.md", "src/lib/old/c-o-m-p.ts", "src/components/Composer.tsx"], "compo");
    expect(ranked[0]).toBe("src/components/Composer.tsx");
  });

  it("follows a typed folder", () => {
    expect(rankPaths(["lib/api.ts", "src/lib/api.ts", "server/api.ts"], "src/api")).toEqual(["src/lib/api.ts"]);
  });

  it("lists shallow files first for an empty query", () => {
    expect(rankPaths(["a/b/c.txt", "z.txt", "a/b.txt"], "")).toEqual(["z.txt", "a/b.txt", "a/b/c.txt"]);
  });
});

describe("listing a working folder", () => {
  it("offers its files with relative and absolute paths and sizes", async () => {
    const root = temp("omb-files-");
    write(root, "README.md", "hello");
    write(root, "src/app.ts", "let a = 1;");
    const listing = await listWorkingFiles(root, "app");
    expect(listing).toEqual({ ok: true, truncated: false, files: [{ path: "src/app.ts", absolutePath: join(root, "src", "app.ts"), size: 10 }] });
  });

  it("never offers a link that points outside the folder, file or folder", async () => {
    const outside = temp("omb-files-outside-");
    write(outside, "secret.txt", "secret");
    write(outside, "deep/key.pem", "key");
    const root = temp("omb-files-");
    write(root, "notes.txt");
    symlinkSync(join(outside, "secret.txt"), join(root, "secret-link.txt"));
    symlinkSync(join(outside, "deep"), join(root, "deep-link"));
    symlinkSync("../" + outside.split("/").at(-1) + "/secret.txt", join(root, "relative-link.txt"));
    expect(await paths(root)).toEqual(["notes.txt"]);
    expect(await paths(root, "secret")).toEqual([]);
    expect(await paths(root, "key")).toEqual([]);
  });

  it("offers a link that stays inside the folder", async () => {
    const root = temp("omb-files-");
    write(root, "docs/plan.md");
    symlinkSync(join(root, "docs", "plan.md"), join(root, "plan-link.md"));
    expect((await paths(root, "plan")).sort()).toEqual(["docs/plan.md", "plan-link.md"]);
  });

  it("checks containment against the folder's real path when the folder is itself a link", async () => {
    const real = temp("omb-files-real-");
    write(real, "inside.txt");
    const outside = temp("omb-files-outside-");
    write(outside, "outside.txt");
    symlinkSync(join(outside, "outside.txt"), join(real, "escape.txt"));
    const holder = temp("omb-files-holder-");
    symlinkSync(real, join(holder, "project"));
    const listing = await listWorkingFiles(join(holder, "project"), "");
    expect(listing.ok && listing.files).toEqual([{ path: "inside.txt", absolutePath: join(holder, "project", "inside.txt"), size: 1 }]);
  });

  it("skips version-control folders and node_modules outside git", async () => {
    const root = temp("omb-files-");
    write(root, "index.js");
    write(root, "node_modules/pkg/index.js");
    write(root, ".git/config");
    expect(await paths(root, "index")).toEqual(["index.js"]);
  });

  it("respects .gitignore in a git folder, tracked and untracked files alike", async () => {
    const root = temp("omb-files-git-");
    git(root, "init", "-q");
    write(root, ".gitignore", "dist/\n*.log\n.env\n");
    write(root, "src/main.ts");
    write(root, "dist/main.js");
    write(root, "debug.log");
    write(root, ".env", "SECRET=1");
    write(root, "draft.md");
    git(root, "add", "src/main.ts", ".gitignore");
    expect((await paths(root)).sort()).toEqual([".gitignore", "draft.md", "src/main.ts"]);
  });

  it("lists only the part of a repository the folder is", async () => {
    const repo = temp("omb-files-git-");
    git(repo, "init", "-q");
    write(repo, "top.txt");
    write(repo, "app/inner.txt");
    expect(await paths(join(repo, "app"))).toEqual(["inner.txt"]);
  });

  it("caps the answer and says more matched", async () => {
    const root = temp("omb-files-");
    for (let i = 0; i < 8; i++) write(root, `file-${i}.txt`);
    const listing = await listWorkingFiles(root, "file", { limit: 3 });
    expect(listing.ok && listing.files.length).toBe(3);
    expect(listing.ok && listing.truncated).toBe(true);
  });

  it("reports a folder that is gone", async () => {
    expect(await listWorkingFiles(join(temp("omb-files-"), "missing"), "")).toEqual({ ok: false, reason: "folder_missing" });
  });
});
