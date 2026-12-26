// Accounts chosen for work that no record holds yet. Work handed out at the
// same time is shared over the accounts of a level (router.ts), and most of
// what is under way is read from the stores: a requester's runs and asks that
// have not ended. Between a choice and its run lies more work (a work copy to
// make, an approval to wait for), in which another call may choose. So a
// choice counts from the moment it is made, in the same step, and is given
// back once its run is kept or its start failed. In this process only: a
// restart starts nothing that was on its way.
export interface Requesting {
  botId: string;
  threadId: string;
}

export interface InUse {
  /** The accounts this requester's calls have chosen and not given back. */
  taken(by: Requesting): string[];
  /** Counts these accounts, one for each choice; the function gives them
   * back, once. */
  take(by: Requesting, accounts: readonly string[]): () => void;
}

export function createInUse(): InUse {
  const held = new Map<string, Set<readonly string[]>>();
  const key = (by: Requesting) => `${by.botId}\u0000${by.threadId}`;
  return {
    taken: (by) => [...(held.get(key(by)) ?? [])].flat(),
    take(by, accounts) {
      const choice = [...accounts];
      const at = key(by);
      const choices = held.get(at) ?? new Set();
      held.set(at, choices.add(choice));
      return () => {
        choices.delete(choice);
        if (!choices.size && held.get(at) === choices) held.delete(at);
      };
    },
  };
}
