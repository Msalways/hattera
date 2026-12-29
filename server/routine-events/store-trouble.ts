// What is wrong with hattera.db, in the few forms the screen has words for.
// Never the error's own words: they can name folders, and not everybody who
// sees a routine sees those. The owner reads them in Needs you.
import type { StoreTrouble } from "../../shared/routine-starts.ts";
import { isDamage } from "../hdb/damage.ts";
import { HdbOpenError } from "../hdb/open.ts";

const SQLITE_FULL = 13;

export function storeTrouble(error: unknown): StoreTrouble | undefined {
  let at = error;
  for (let deep = 0; at instanceof Error && deep < 5; deep++, at = at.cause) {
    if (at instanceof HdbOpenError && (at.code === "schema_too_new" || at.code === "unknown_migration")) return "newer";
    if (isDamage(at)) return "damaged";
    const { code, errcode } = at as NodeJS.ErrnoException & { errcode?: number };
    if (code === "ENOSPC" || code === "EDQUOT" || ((errcode ?? 0) & 0xff) === SQLITE_FULL) return "full";
  }
  return undefined;
}

export function storeTroubleWords(app: string, file: StoreTrouble | undefined): string {
  const start = `Hattera cannot keep what it sees in ${app}`;
  switch (file) {
    case "full": return `${start}: the disk is full. Make room. If it goes on, restart Hattera.`;
    case "damaged": return `${start}: its file for this is damaged. The owner sees in Needs you what to do.`;
    case "newer": return `${start}: a newer Hattera made its file for this. Update Hattera.`;
    case undefined: return `${start}: it cannot use its file for this. Check that the disk has room. If it goes on, restart Hattera.`;
  }
}
