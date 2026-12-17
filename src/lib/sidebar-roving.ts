// Up and Down move between the sidebar's conversation rows (SB3): bots,
// rooms and threads, in the order they are drawn, skipping hidden ones.
// Home and End go to the first and last. The rows stay ordinary tab stops.

/** Every row a person can open from the sidebar. */
export const SIDEBAR_ROW_SELECTOR = "[data-sidebar-bot-row][role=button], button[data-sidebar-group-row], button[data-sidebar-thread-row]";

const KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

/** The row the key moves to, or null when the key is not a move or focus is
 * not on a row. */
export function nextSidebarRow(rows: readonly HTMLElement[], current: Element | null, key: string): HTMLElement | null {
  if (!KEYS.has(key) || !current) return null;
  const at = rows.findIndex((row) => row === current);
  if (at < 0) return null;
  if (key === "Home") return rows[0] ?? null;
  if (key === "End") return rows.at(-1) ?? null;
  const next = at + (key === "ArrowDown" ? 1 : -1);
  return rows[Math.max(0, Math.min(rows.length - 1, next))] ?? null;
}

/** The rows in a sidebar a person can reach: not inside a hidden, inert or
 * closing part (a collapsed list, a menu playing its close). */
export function sidebarRows(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(SIDEBAR_ROW_SELECTOR)].filter((row) => !row.closest("[hidden], [inert], [aria-hidden=true]"));
}
