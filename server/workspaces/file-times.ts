// Whether the disk a work copy is on lets git tell a changed file by what
// the system records of it: a change time no program can set, and an inode
// that a file put in another's place does not have. FAT, exFAT and some
// network mounts have no such times or numbers, and git for Windows does not
// see them. There Hattera reads every file each time (fresh-index.ts).
//
// Asked of the disk, not of a list of its kinds: a file is made beside the
// work copy, never in it, and its times are set back. What this cannot see
// is a disk another machine writes to as well, where news of a change may
// come late.
import { lstat, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { ulid } from "../hdb/ulid.ts";

const LONG_AGO = 1_000_000_000;
/** Between two changes: the second is for a disk that counts in seconds. */
const WAITS_MS = [30, 1_100];

/** Why the times and inodes in `folder` say nothing, or null. */
export async function probeFolder(folder: string): Promise<string | null> {
  const file = join(folder, `.hattera-times-${ulid()}`);
  const other = `${file}.2`;
  try {
    await writeFile(file, "x", { flag: "wx" });
    const made = await lstat(file, { bigint: true });
    let moved = false;
    for (const ms of WAITS_MS) {
      await wait(ms);
      await utimes(file, LONG_AGO, LONG_AGO);
      moved = (await lstat(file, { bigint: true })).ctimeNs > made.ctimeNs;
      if (moved) break;
    }
    if (!moved) return "it keeps no change time of a file";
    await writeFile(other, "x", { flag: "wx" });
    const second = await lstat(other, { bigint: true });
    await rename(other, file);
    const placed = await lstat(file, { bigint: true });
    if (made.ino === 0n || placed.ino === made.ino || placed.ino !== second.ino) return "it gives files no lasting number";
    return null;
  } catch (error) {
    return `it could not be tried: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await Promise.all([file, other].map((path) => rm(path, { force: true }).catch(() => undefined)));
  }
}

const known = new Map<number, Promise<boolean>>();

/** Whether git can tell a changed file in the work copy at `path`. Asked
 * once per disk; one that cannot is named in the log. */
export async function timesTell(path: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform === "win32") return false;
  const beside = dirname(path);
  const { dev } = await stat(path);
  // A disk mounted at the work copy itself has no place beside it to try.
  if ((await stat(beside)).dev !== dev) return false;
  let answer = known.get(dev);
  if (!answer) {
    answer = probeFolder(beside).then((why) => {
      if (why !== null) console.warn(`[workspaces] every file is read each time in the work copies on the disk of ${beside}: ${why}`);
      return why === null;
    });
    known.set(dev, answer);
  }
  return answer;
}
