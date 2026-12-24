// The server build's files, and the files they import.
//
// `tsc` emits only what it compiles: an import of a plain JavaScript or JSON
// file (shared/product-compat.mjs) stays in its output, pointing at a file
// that is not there. The entry points are bundled and hold such files inside
// them; the modules emitted beside them are not. scripts/bundle-server.mjs
// ends with completeServerBuild, which copies each such file from its place
// in the source tree, and fails the build when an import still points at
// nothing.
import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

/** What the build copies as it is: files `tsc` leaves imports of but does not
 * emit. */
export const COPIED_EXTENSIONS = [".mjs", ".cjs", ".json"];

/** A path inside `folder`, written with `/` on every system. */
const within = (folder, path) => relative(folder, path).split(sep).join("/");

/** Every relative import in the JavaScript under `folder` that names no
 * file, as paths relative to it, with `/`. Read by esbuild's own parser. */
export async function missingImports(folder) {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !within(folder, path).split("/").includes("node_modules"));
  const missing = new Map();
  await build({
    entryPoints: files,
    bundle: true,
    write: false,
    outdir: join(folder, "unwritten"),
    platform: "node",
    format: "esm",
    logLevel: "error",
    plugins: [{
      name: "check-relative-imports",
      setup(check) {
        check.onResolve({ filter: /.*/ }, ({ path, importer, kind }) => {
          if (kind === "entry-point") return undefined;
          if (/^\.\.?(?:\/|$)/.test(path)) {
            const target = resolve(dirname(importer), path);
            if (!existsSync(target)) {
              const name = within(folder, target);
              missing.set(name, [...(missing.get(name) ?? []), within(folder, importer)]);
            }
          }
          return { path, external: true };
        });
      },
    }],
  });
  return [...missing].map(([file, importers]) => ({ file, importers }));
}

/** Copies into `built` the plain files its modules import from the same place
 * under `source`, and theirs, and throws when any import names nothing. */
export async function completeServerBuild(built, source) {
  const copied = [];
  for (;;) {
    const missing = await missingImports(built);
    const available = missing.filter(({ file }) => !file.startsWith("..") && COPIED_EXTENSIONS.includes(extname(file)) && existsSync(join(source, file)));
    if (!available.length) {
      if (missing.length) {
        throw new Error(`The server build imports files it does not have:\n${missing.map(({ file, importers }) => `  ${file} (from ${importers.join(", ")})`).join("\n")}`);
      }
      return copied;
    }
    for (const { file } of available) {
      mkdirSync(dirname(join(built, file)), { recursive: true });
      copyFileSync(join(source, file), join(built, file));
      copied.push(file);
    }
  }
}
