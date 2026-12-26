#!/usr/bin/env node
// What a script needs to run somewhere that has none of this repository:
// itself, and every file it imports by a relative path, followed through.
//
// A smoke test that copies source files into a container used to list them
// by hand. The list went stale the day one of those files gained an import,
// and the step failed on a missing module. The files are worked out here
// instead, so the copy follows the imports.
//
//   node scripts/testing/import-closure.mjs <entry>...            prints the files
//   node scripts/testing/import-closure.mjs --stage <dir> <entry>...
//       copies them into <dir>, each under its path in the repository
//
// It fails, naming the file, on an import of an installed package (the place
// it is copied to has none) and on a relative import that does not exist.
// Imports that only name types are left out: Node removes them when it
// strips types. What it does not see: a path built at run time.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// `import … from "x"`, `export … from "x"`, `import "x"` and `import("x")`.
const IMPORT = /\b(import|export)(\s+type)?\b([^"'`;()]*?)\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

/** Comments can hold the word `import`; strings are left alone, since a
 * specifier is one. */
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** The files `entries` need, as paths from `root` written with `/` on every
 * system, each once, entries first. */
export function importClosure(entries, root = ROOT) {
  const seen = new Set();
  const visit = (file, from) => {
    const path = posix.normalize(file);
    if (seen.has(path)) return;
    if (!existsSync(join(root, path))) {
      throw new Error(from ? `${from} imports ${path}, which does not exist` : `${path} does not exist`);
    }
    seen.add(path);
    const text = withoutComments(readFileSync(join(root, path), "utf8"));
    for (const match of text.matchAll(IMPORT)) {
      const typeOnly = Boolean(match[2]);
      const specifier = match[4] ?? match[5] ?? match[6];
      if (typeOnly || specifier.startsWith("node:")) continue;
      if (!specifier.startsWith(".")) {
        throw new Error(`${path} imports the package "${specifier}", which is not there where this is copied to`);
      }
      visit(posix.join(posix.dirname(path), specifier), path);
    }
  };
  for (const entry of entries) visit(relative(root, resolve(root, entry)).split(sep).join("/"), null);
  return [...seen];
}

/** Copies the files into `dir`, each under its path from `root`. */
export function stage(entries, dir, root = ROOT) {
  const files = importClosure(entries, root);
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(root, file), join(dir, file));
  }
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--stage");
  const dir = at >= 0 ? args.splice(at, 2)[1] : null;
  if (!args.length || (at >= 0 && !dir)) {
    console.error("usage: import-closure.mjs [--stage <dir>] <entry>...");
    process.exit(2);
  }
  try {
    const files = dir ? stage(args, dir) : importClosure(args);
    console.log(files.join("\n"));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
