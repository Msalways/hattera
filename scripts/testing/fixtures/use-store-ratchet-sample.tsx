// Sample for scripts/testing/use-store-ratchet.test.ts: two useStore() calls.
declare function useStore(): { state: { bots: unknown[] } };
declare function useStoreActions(): unknown;

export function One() {
  const { state } = useStore();
  return state.bots.length;
}

export function Two() {
  useStoreActions();
  return useStore()
    .state.bots.length;
}
