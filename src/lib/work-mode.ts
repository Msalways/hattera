// Personal or Code (UI-21): one switch for the whole app. It changes what
// the sidebar and the tray list (each bot's and room's SV-10 tag), which
// panel tabs a chat has, and one accent family (data-mode on the root, see
// styles.css). Layout and the open conversation stay. A device preference,
// like Simple/Advanced; the tags themselves live on the server.
import { useSyncExternalStore } from "react";
import type { WorkMode } from "../../shared/shows-in";
import { readAdvancedMode } from "./interface-mode";

export const WORK_MODE_KEY = "omb-work-mode";

// Kept for the session when storage is blocked or full; another window's
// storage event supersedes it.
let sessionChoice: WorkMode | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function stored(): WorkMode | undefined {
  try {
    const value = storage()?.getItem(WORK_MODE_KEY);
    return value === "personal" || value === "code" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The mode now. main.tsx settles the first one before the first paint, so
 * the bare fallback only answers where nothing settled it (tests). */
export function readWorkMode(): WorkMode {
  return sessionChoice ?? stored() ?? "personal";
}

/** The accent family follows the mode. */
function stamp(mode: WorkMode): void {
  if (typeof document !== "undefined") document.documentElement.dataset.mode = mode;
}

/** At boot, after Simple/Advanced has settled: never chosen, Advanced (every
 * technical control, Changes and Terminal included) starts in Code and Simple
 * in Personal. Fixed once, so a later Simple/Advanced change never moves
 * someone between modes. Paints the accent before the first frame. */
export function settleWorkModeDefault(): void {
  let mode = stored();
  if (!mode) {
    mode = readAdvancedMode() ? "code" : "personal";
    try {
      storage()?.setItem(WORK_MODE_KEY, mode);
    } catch {
      sessionChoice = mode;
    }
  }
  stamp(mode);
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== WORK_MODE_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
  stamp(readWorkMode());
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function setWorkMode(mode: WorkMode): void {
  sessionChoice = mode;
  try {
    storage()?.setItem(WORK_MODE_KEY, mode);
  } catch {
    // The switch still takes effect for this session when storage is full.
  }
  stamp(mode);
  notify();
}

export function toggleWorkMode(): WorkMode {
  const next: WorkMode = readWorkMode() === "code" ? "personal" : "code";
  setWorkMode(next);
  return next;
}

export function useWorkMode(): WorkMode {
  // The app renders only in the browser; static renders (tests) read the same.
  return useSyncExternalStore(subscribe, readWorkMode, readWorkMode);
}

/** Cmd Shift M (Ctrl Shift M elsewhere) switches the mode. A Live call owns
 * the same chord for mute while it runs; the caller checks that first. */
export function isWorkModeShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing" | "defaultPrevented">,
  isMac: boolean,
): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey || !event.shiftKey) return false;
  const modifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return modifier && event.key.toLowerCase() === "m";
}
