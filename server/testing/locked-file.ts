// A file that cannot be deleted: locked in Finder, or held open by another
// program on Windows.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** From now on `file` cannot be deleted. Returns what lets it go. */
export function lockFile(file: string): () => void {
  const real = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (path === file) throw new Error("not permitted");
    real(path, options);
  };
  syncBuiltinESMExports();
  return () => {
    fs.rmSync = real;
    syncBuiltinESMExports();
  };
}
