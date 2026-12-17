// K-17: take the listed files out of a verified npm tarball. Only regular
// files at exactly the listed paths are written; everything else in the
// archive (install scripts, other platforms' binaries, symlinks, hard links,
// devices) is skipped. Nothing in the package is ever run: no npm, no
// lifecycle script, only tar reading bytes.
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import * as tar from "tar";

import type { ExtractedFile } from "./manifest.ts";

export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtractError";
  }
}

const sha256Of = (path: string): Promise<string> => new Promise((resolve, reject) => {
  const hash = createHash("sha256");
  createReadStream(path).on("data", (chunk) => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
});

/** Extracts `files` from the tarball at `archive` (gzip or plain) into
 * `scratch`, then moves each to `destination/<to>`. Fails, having moved
 * nothing it was not asked for, when a listed path is missing, is not a
 * regular file, or fails its optional sha256. */
export async function extractListed(archive: string, files: readonly ExtractedFile[], scratch: string, destination: string): Promise<void> {
  const wanted = new Map(files.map((file) => [file.from, file]));
  mkdirSync(scratch, { recursive: true });
  await tar.x({
    file: archive, cwd: scratch, strict: true, preservePaths: false, noChmod: true, umask: 0o022, brotli: false, zstd: false,
    // The archive's own path, before tar strips anything.
    filter: (path, entry) => wanted.has(path) && "type" in entry && entry.type === "File",
  });
  for (const file of files) {
    const extracted = join(scratch, file.from);
    let regular = false;
    try { regular = lstatSync(extracted).isFile(); } catch { regular = false; }
    if (!regular) throw new ExtractError(`${file.from} is not a file in the package`);
    if (file.sha256 && await sha256Of(extracted) !== file.sha256) throw new ExtractError(`${file.from} failed its sha256 check`);
    const target = join(destination, file.to);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(extracted, target);
  }
}
