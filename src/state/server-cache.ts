// Server reads that are not folded from live frames, kept by key (UI-05).
// Before this, each view fetched its own copy into useState: two views
// showing the model pool asked twice, and a stream gap left both stale. Here
// one key is one request however many views read it, a write's answer
// replaces the entry for every reader, and after a stream gap every key that
// is on screen is asked again (refetchAll from the store's gap handling).
import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from "react";

export type ResourceState<T> =
  | { status: "loading"; data?: undefined; error?: undefined }
  | { status: "ready"; data: T; error?: undefined }
  | { status: "error"; data?: T; error: Error };

interface Entry {
  state: ResourceState<unknown>;
  load: (() => Promise<unknown>) | null;
  inFlight: Promise<void> | null;
  /** Bumped by every set and every new load: an answer from an older one is
   * older news and is dropped. */
  generation: number;
  /** A frame said the answer in flight is already old: ask once more when
   * it lands, instead of showing it. */
  stale: boolean;
  listeners: Set<() => void>;
}

export interface ServerCache {
  read<T>(key: string): ResourceState<T>;
  subscribe(key: string, listener: () => void): () => void;
  /** Ask the server, sharing a request for this key that is already out
   * unless `force`. A view that mounts asks again, as it did when it kept
   * its own copy; what is already held shows meanwhile. */
  fetch<T>(key: string, load: () => Promise<T>, options?: { force?: boolean }): Promise<void>;
  /** A write's answer: what the server now holds. */
  set<T>(key: string, data: T): void;
  /** After a stream gap: ask again for every key a view still reads, and
   * forget the rest so a later reader starts fresh. */
  refetchAll(): Promise<void>;
  /** A live frame said what these keys hold changed: ask again for each one
   * a view reads, forget the rest. A burst of frames costs one request per
   * key in flight and one after it, never one per frame. */
  invalidate(matches: (key: string) => boolean): void;
}

const LOADING: ResourceState<never> = { status: "loading" };

export function createServerCache(): ServerCache {
  const entries = new Map<string, Entry>();
  const entry = (key: string): Entry => {
    let found = entries.get(key);
    if (!found) {
      found = { state: LOADING, load: null, inFlight: null, generation: 0, stale: false, listeners: new Set() };
      entries.set(key, found);
    }
    return found;
  };
  const publish = (target: Entry, state: ResourceState<unknown>) => {
    target.state = state;
    for (const listener of target.listeners) listener();
  };
  const run = (key: string, target: Entry): Promise<void> => {
    const load = target.load;
    if (!load) return Promise.resolve();
    const generation = ++target.generation;
    target.stale = false;
    let request: Promise<void> | undefined;
    request = (async () => {
      try {
        const data = await load();
        if (target.generation === generation && !target.stale) publish(target, { status: "ready", data });
      } catch (cause) {
        if (target.generation !== generation || target.stale) return;
        const error = cause instanceof Error ? cause : new Error(String(cause));
        // Keep what was shown: a failed refresh is reported beside it.
        publish(target, { status: "error", data: target.state.data, error });
      } finally {
        if (target.inFlight === request) {
          target.inFlight = null;
          if (target.stale && target.generation === generation && target.listeners.size > 0) void run(key, target);
        }
        if (target.listeners.size === 0 && entries.get(key) === target && target.state.status !== "ready") entries.delete(key);
      }
    })();
    target.inFlight = request;
    return request;
  };
  return {
    read: <T,>(key: string) => (entries.get(key)?.state ?? LOADING) as ResourceState<T>,
    subscribe: (key, listener) => {
      const target = entry(key);
      target.listeners.add(listener);
      return () => target.listeners.delete(listener);
    },
    fetch: (key, load, options) => {
      const target = entry(key);
      target.load = load;
      if (target.inFlight && !options?.force) return target.inFlight;
      return run(key, target);
    },
    set: (key, data) => {
      const target = entry(key);
      target.generation++;
      target.inFlight = null;
      target.stale = false;
      publish(target, { status: "ready", data });
    },
    refetchAll: async () => {
      const reads: Promise<void>[] = [];
      for (const [key, target] of entries) {
        if (target.listeners.size === 0) entries.delete(key);
        else reads.push(run(key, target));
      }
      await Promise.all(reads);
    },
    invalidate: (matches) => {
      for (const [key, target] of entries) {
        if (!matches(key)) continue;
        if (target.listeners.size === 0) entries.delete(key);
        else if (target.inFlight) target.stale = true;
        else void run(key, target);
      }
    },
  };
}

export const ServerCacheContext = createContext<ServerCache | null>(null);

export function useServerCache(): ServerCache {
  const cache = useContext(ServerCacheContext);
  if (!cache) throw new Error("useServerResource outside provider");
  return cache;
}

/** One server read by key. `load` should depend only on what the key names:
 * two views with the same key share one request and one answer. */
export function useServerResource<T>(key: string, load: () => Promise<T>): ResourceState<T> & {
  refetch: () => Promise<void>;
  set: (data: T) => void;
} {
  const cache = useServerCache();
  const subscribe = useCallback((listener: () => void) => cache.subscribe(key, listener), [cache, key]);
  const read = useCallback(() => cache.read<T>(key), [cache, key]);
  const state = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    void cache.fetch(key, load);
    // The key names the read; a new `load` closure for the same key is the same read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache, key]);
  const refetch = useCallback(() => cache.fetch(key, load, { force: true }), [cache, key, load]);
  const set = useCallback((data: T) => cache.set(key, data), [cache, key]);
  return { ...state, refetch, set };
}
