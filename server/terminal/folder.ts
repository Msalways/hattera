// Where the Terminal tab's shell starts. The client names a thread, never a
// path: the folder is the one the thread's next turn works in, as the server
// records it, and it is checked here before every ticket and again when the
// socket opens.
//
// The check canonicalises the folder (realpath, so a symlink cannot point the
// shell somewhere the panel does not show) and refuses what is not a plain
// project folder: a relative or missing path, a file, the filesystem root and
// the owner's home folder itself.
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";

export type TerminalFolder = { ok: true; folder: string } | { ok: false; reason: string };

export function checkTerminalFolder(recorded: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): TerminalFolder {
  if (!isAbsolute(recorded)) return { ok: false, reason: "the working folder must be an absolute path" };
  let folder: string;
  try {
    folder = realpathSync.native(resolve(recorded));
    if (!statSync(folder).isDirectory()) return { ok: false, reason: "the working folder is not a folder" };
  } catch {
    return { ok: false, reason: "the working folder does not exist" };
  }
  const same = (a: string, b: string) => platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (same(folder, parse(folder).root)) return { ok: false, reason: "the terminal does not open at the filesystem root" };
  const requestedHome = resolve(home);
  const realHome = existsSync(requestedHome) ? realpathSync.native(requestedHome) : requestedHome;
  if (same(folder, realHome) || same(folder, requestedHome)) return { ok: false, reason: "the terminal does not open in the home folder itself" };
  return { ok: true, folder };
}
