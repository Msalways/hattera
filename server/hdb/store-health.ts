// Whether the store (store.ts) can be used: why it did not open at this
// start, or what fails while it runs. In memory only, for this server's
// life. Needs you shows it as one item (needs-you/health.ts).

export interface StoreFailure {
  /** It did not open at this start, or it fails while it runs. */
  status: "not_opened" | "failing";
  error: unknown;
  at: number;
}

let notOpened: StoreFailure | null = null;
/** What fails while the store runs, by what needed it, the oldest first. */
const failing = new Map<string, StoreFailure>();
const listeners = new Set<() => void>();

/** Why the last start did not open it, or why it fails now; or null. */
export function storeFailure(): StoreFailure | null {
  return notOpened ?? failing.values().next().value ?? null;
}

/** Calls `listener` when a running store begins to fail, when the reason
 * changes, and when it works again. */
export function onStoreFailureChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `use` of the store failed for this reason, or worked (null). True when
 * that is new, so that a caller says it once. A use that goes on failing for
 * another reason (full, then damaged) says the newer one. */
export function recordStoreUse(use: string, why: string | null, at: number): boolean {
  const before = storeFailure();
  const known = failing.has(use);
  if (why === null) failing.delete(use);
  else {
    const was = failing.get(use);
    if ((was?.error as Error | undefined)?.message !== why) failing.set(use, { status: "failing", error: new Error(why), at: was?.at ?? at });
  }
  if (storeFailure() !== before) {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        console.error(`[store] a failure listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return known === (why === null);
}

export function recordStoreNotOpened(error: unknown, at: number): void {
  notOpened = { status: "not_opened", error, at };
}

/** Before an opening, and after a close. */
export function resetStoreHealth(): void {
  notOpened = null;
  failing.clear();
}
