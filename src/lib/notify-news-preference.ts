// Whether this computer raises a desktop banner for news that needs nothing
// from the owner: a bot finished, a turn or routine failed, results came in
// (UI-22). Off by default: only what blocks on the owner interrupts (an
// approval, a question, a request for their hands); the rest waits quietly
// in the sidebar and the Needs you tray. Kept per computer, like sounds.
import { useSyncExternalStore } from "react";

export const NOTIFY_NEWS_KEY = "omb-notify-news";

let sessionChoice: boolean | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Plain function: the notification path runs outside React. */
export function notifyNewsEnabled(): boolean {
  if (sessionChoice !== undefined) return sessionChoice;
  try {
    return storage()?.getItem(NOTIFY_NEWS_KEY) === "1";
  } catch {
    return false;
  }
}

function onStorage(event: StorageEvent) {
  if (event.key !== NOTIFY_NEWS_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function setNotifyNews(enabled: boolean): void {
  sessionChoice = enabled;
  try {
    storage()?.setItem(NOTIFY_NEWS_KEY, enabled ? "1" : "0");
  } catch {
    // The setting still changes for this session when storage is full.
  }
  for (const listener of listeners) listener();
}

export function useNotifyNews(): boolean {
  return useSyncExternalStore(subscribe, notifyNewsEnabled, notifyNewsEnabled);
}
