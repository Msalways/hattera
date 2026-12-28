// The free space of a disk, as the file system says it.
import { statfsSync } from "node:fs";

export function freeVolumeBytes(path: string): number {
  const disk = statfsSync(path, { bigint: true });
  const free = disk.bavail * disk.bsize;
  return free > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(free);
}
