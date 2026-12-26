// Saving on the Models screen. Every change is saved at once, like the rest
// of Settings, and the last one can be undone. A move shows before the server
// answers; moves made while a save is out go together in the next one. What
// is kept is each move, not the groups it made: when the models or the groups
// changed underneath (409), the moves are made again on what is there now,
// so nobody else's change is written over, and the screen says so.
import { useCallback, useRef, useState } from "react";
import { ApiError, request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { errorText } from "@/lib/routing-errors";
import { fitGroups, groupsOf, groupsToShow, placeToReturn, putModel, selectionKey, stacksOf, type GroupPlace, type Stacks } from "@/lib/model-groups";
import { routingRoutes } from "../../../shared/api/routing";
import type { PoolGroups, PoolKey, PoolPatch, PoolResponse } from "../../../shared/routing";

/** How often a save follows a pool that keeps changing before it asks. */
const FOLLOWS = 3;

/** One move, or, with no model, the draft taken as it is. */
export interface Move {
  model: PoolKey | null;
  to: GroupPlace | null;
}

/** What was just done, in words, and the way back. */
export interface Said {
  text: string;
  undo: (() => void) | null;
  /** Moves of one model in a row are one move to undo. */
  moved: { key: string; from: GroupPlace | null } | null;
}

export interface NotSaved {
  text: string;
  again: (() => void) | null;
}

export interface ModelSaves {
  /** The levels to show: the pool's, with the moves not saved yet. */
  shown: Stacks;
  /** A change that is not a move is being saved. */
  busy: boolean;
  said: Said | null;
  notSaved: NotSaved | null;
  /** Put a model in a place, or in no group. A move that is itself the way
   * back from something offers no undo. */
  move(model: PoolKey, to: GroupPlace | null, text: string, wayBack?: boolean): void;
  /** Several moves as one; `back` are the moves that undo them. */
  moveAll(moves: readonly Move[], back: readonly Move[], text: string): void;
  /** Take Hattera's draft as it is. */
  accept(text: string): void;
  /** Save anything else. True when it was saved. */
  save(body: PoolPatch, done?: { text: string; undo?: () => void }): Promise<boolean>;
  /** Put away what was said. */
  hush(): void;
  /** Take the pool another request answers with. It does not wait for the
   * saves, nor they for it: a sign-in check takes a model turn. */
  read(ask: () => Promise<PoolResponse>): Promise<void>;
}

const withMoves = (pool: PoolResponse, moves: readonly Move[]): Stacks => {
  const start = stacksOf(fitGroups(groupsToShow(pool), pool), pool.entries);
  const moved = moves.reduce((stacks, move) => (move.model ? putModel(stacks, move.model, move.to) : stacks), start);
  return stacksOf(fitGroups(groupsOf(moved), pool), pool.entries);
};
const groupsToSave = (pool: PoolResponse, moves: readonly Move[]): PoolGroups => groupsOf(withMoves(pool, moves));

export function useModelSaves(pool: PoolResponse, onChange: (next: PoolResponse) => void): ModelSaves {
  const [unsaved, setUnsaved] = useState<readonly Move[]>([]);
  const [pending, setPending] = useState(0);
  const [said, setSaid] = useState<Said | null>(null);
  const [notSaved, setNotSaved] = useState<NotSaved | null>(null);
  const latest = useRef(pool);
  latest.current = pool;
  const waiting = useRef<Move[]>([]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const take = useCallback((next: PoolResponse) => {
    latest.current = next;
    onChange(next);
  }, [onChange]);
  const inTurn = <T,>(job: () => Promise<T>): Promise<T> => {
    const run = queue.current.then(job);
    queue.current = run.catch(() => undefined);
    return run;
  };

  const sendMoves = async () => {
    const moves = waiting.current;
    if (!moves.length) return;
    waiting.current = [];
    try {
      let followed = false;
      for (let attempt = 1; ; attempt++) {
        const there = new Set(latest.current.entries.filter((entry) => entry.whyNot !== "removed").map(selectionKey));
        const left = moves.filter((move) => move.model && !there.has(selectionKey(move.model)));
        // Every model that was to move is gone: there is nothing to save.
        if (left.length === moves.length) {
          setSaid({ text: t("settings.routing.models.followedLeft"), undo: null, moved: null });
          return;
        }
        try {
          take(await request(routingRoutes.patchPool, { body: { groups: groupsToSave(latest.current, moves), version: latest.current.version } }));
          break;
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 409) || attempt === FOLLOWS) throw cause;
          const before = latest.current.version;
          take(await request(routingRoutes.pool));
          // The pool did not move on: it was refused for another reason.
          if (latest.current.version === before) throw cause;
          followed = true;
        }
      }
      if (followed) setSaid((now) => ({ undo: null, moved: null, ...now, text: t("settings.routing.models.followed") }));
    } catch (cause) {
      setSaid(null);
      setNotSaved({ text: t("settings.routing.models.notSaved", { error: errorText(cause) }), again: () => send(moves) });
    } finally {
      setUnsaved(waiting.current);
    }
  };
  const send = (moves: readonly Move[]) => {
    waiting.current = [...waiting.current, ...moves];
    setUnsaved((current) => [...current, ...moves]);
    setNotSaved(null);
    void inTurn(sendMoves);
  };

  const shown = withMoves(pool, unsaved);
  const move: ModelSaves["move"] = (model, to, text, wayBack = false) => {
    const key = selectionKey(model);
    const from = said?.moved?.key === key ? said.moved.from : placeToReturn(shown, model);
    setSaid({
      text,
      moved: wayBack ? null : { key, from },
      undo: wayBack ? null : () => {
        setSaid({ text: t("settings.routing.models.undone"), undo: null, moved: null });
        send([{ model, to: from }]);
      },
    });
    send([{ model, to }]);
  };
  const moveAll: ModelSaves["moveAll"] = (moves, back, text) => {
    setSaid({
      text,
      moved: null,
      undo: () => {
        setSaid({ text: t("settings.routing.models.undone"), undo: null, moved: null });
        send(back);
      },
    });
    send(moves);
  };
  const accept: ModelSaves["accept"] = (text) => {
    setSaid({ text, undo: null, moved: null });
    send([{ model: null, to: null }]);
  };
  const save: ModelSaves["save"] = async (body, done) => {
    setPending((count) => count + 1);
    setNotSaved(null);
    try {
      await inTurn(async () => take(await request(routingRoutes.patchPool, { body })));
      setSaid(done ? { text: done.text, undo: done.undo ?? null, moved: null } : null);
      return true;
    } catch (cause) {
      setSaid(null);
      setNotSaved({ text: t("settings.routing.models.notSaved", { error: errorText(cause) }), again: null });
      // The pool moved on: show it as it is now, to decide on that.
      if (cause instanceof ApiError && cause.status === 409) await request(routingRoutes.pool).then(take, () => undefined);
      return false;
    } finally {
      setPending((count) => count - 1);
    }
  };
  const read: ModelSaves["read"] = async (ask) => {
    setNotSaved(null);
    try {
      take(await ask());
    } catch (cause) {
      setNotSaved({ text: errorText(cause), again: null });
    }
  };
  return { shown, busy: pending > 0, said, notSaved, move, moveAll, accept, save, read, hush: () => { setSaid(null); setNotSaved(null); } };
}
