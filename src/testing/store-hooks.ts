// For component tests that stub `useStore()` in "@/state/store" instead of
// rendering a StoreProvider: the selector hooks (UI-05) read the stubbed
// value, so one stub serves a view whether it reads through useStore() or
// through useAppSelector() and the resource hooks. Beside the store mock:
//
//   import * as stubbedStore from "@/state/store";
//   vi.mock("@/state/app-store", async (importOriginal) => ({
//     ...await importOriginal<typeof import("@/state/app-store")>(),
//     ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
//   }));
//
// The getter runs when a view renders, after the test's imports have loaded.
// The hooks call no React hook of their own, as the stub did not, so a test
// that calls a component as a plain function keeps working. New tests should
// render the view inside StoreProvider or BotEditorStore instead.
import type { StoreActions } from "@/state/app-store";
import type { AppState } from "@/state/store";

type StoreValue = { state: unknown } & Partial<StoreActions>;

export function storeHooksFrom(value: () => StoreValue) {
  const state = () => value().state as AppState;
  const actions = (): StoreActions => {
    const current = value();
    return {
      dispatch: current.dispatch ?? (() => {}),
      flushBotPatches: current.flushBotPatches ?? (async () => null),
      refreshInstances: current.refreshInstances ?? (async () => {}),
      refreshModels: current.refreshModels ?? (async () => {}),
    };
  };
  return {
    useAppSelector: <T,>(selector: (state: AppState) => T): T => selector(state()),
    useStoreDispatch: () => actions().dispatch,
    useStoreActions: actions,
    useGetState: () => state,
  };
}
