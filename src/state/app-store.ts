// The app state behind a subscription, so a view can ask for the part it
// shows and re-render only when that part changes (UI-05, spike S-UI-2).
//
// The reducer in store.tsx stays the one place that folds commands, REST
// snapshots and live frames into state. What this file changes is who hears
// about a change: useStore() still hears every one (the compatibility layer
// for views not moved yet), while useAppSelector() hears only a change to the
// value its selector returns. A presence frame for one bot gives that bot a
// new object and leaves every other bot, room and thread as it was, so a view
// that selects one bot is not woken by another's.
import { createContext, useContext, useRef, useSyncExternalStore, type Dispatch } from "react";
import type { Action, AppState } from "./store";
import type { WireBot } from "../../shared/wire";

/** Where views read the state from: the app's store, or a scoped copy (an
 * unsaved bot editor, a test fixture) that never changes on its own. */
export interface StateSource {
  getState: () => AppState;
  subscribe: (listener: () => void) => () => void;
}

export interface AppStore extends StateSource {
  dispatch: Dispatch<Action>;
}

export function createAppStore(reducer: (state: AppState, action: Action) => AppState, initial: AppState): AppStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch: (action) => {
      const next = reducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

/** A source over a fixed state: scoped editors and tests. A new state is a
 * new source, so its readers re-render through the context. */
export function fixedSource(state: AppState): StateSource {
  return { getState: () => state, subscribe: () => () => {} };
}

/** The commands a view can send. Stable for the life of the provider, so a
 * view that only sends never re-renders for a state change. */
export interface StoreActions {
  dispatch: Dispatch<Action>;
  /** Commit any debounced profile edits before an operation reads the bot. */
  flushBotPatches: (botId: string) => Promise<WireBot | null>;
  /** Re-fetch engine availability: after an install, without a restart. */
  refreshInstances: (options?: { reportErrors?: boolean }) => Promise<void>;
  /** Explicit provider/network model discovery. */
  refreshModels: (instanceId: string) => Promise<void>;
}

export const StateSourceContext = createContext<StateSource | null>(null);
export const StoreActionsContext = createContext<StoreActions | null>(null);

function useSource(): StateSource {
  const source = useContext(StateSourceContext);
  if (!source) throw new Error("useAppSelector outside provider");
  return source;
}

/** The part of the state a view shows. The view re-renders when the selected
 * value changes (Object.is, or `isEqual` for a value built per call). */
export function useAppSelector<T>(selector: (state: AppState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  const source = useSource();
  const last = useRef<{ source: StateSource; state: AppState; selector: (state: AppState) => T; value: T } | null>(null);
  const read = () => {
    const state = source.getState();
    const previous = last.current;
    if (previous && previous.source === source && previous.state === state && previous.selector === selector) return previous.value;
    const value = selector(state);
    // An equal answer keeps the value the view already has, so React sees
    // no change and the view stays as it is.
    const kept = previous && previous.source === source && isEqual(previous.value, value) ? previous.value : value;
    last.current = { source, state, selector, value: kept };
    return kept;
  };
  return useSyncExternalStore(source.subscribe, read, read);
}

/** Sending without reading: never re-renders for a state change. */
export function useStoreDispatch(): Dispatch<Action> {
  return useStoreActions().dispatch;
}

export function useStoreActions(): StoreActions {
  const actions = useContext(StoreActionsContext);
  if (!actions) throw new Error("useStoreActions outside provider");
  return actions;
}

/** Equal when both hold the same keys with Object.is-equal values. */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) => Object.hasOwn(b, key) && Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** The state at the moment of a call, for an event handler that needs more
 * than the view shows (opening a thread, routing a click). Reading it does
 * not subscribe, so the view does not re-render for it. */
export function useGetState(): () => AppState {
  return useSource().getState;
}
