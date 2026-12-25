// One short turn Hattera runs on an engine to learn a fact about it, through
// the generic adapter contract only (model facts, rules 3 and 5): the
// permission check (enforcement-probe.ts) and the sign-in check
// (auth-check.ts) both run one. The turn gets its own thread, so nothing of
// the owner's sees it; every ask it raises is denied with `denial`; it is
// stopped when it runs past `timeoutMs`; and its session is closed after.
//
// This reports what the turn did and leaves the verdict to the caller.
import { rm } from "node:fs/promises";
import { newId, type ProviderAdapter, type RuntimeEvent, type SendTurnInput } from "../contracts.ts";

/** What a check needs of an adapter: the generic contract only. */
export type CheckAdapter = Pick<ProviderAdapter, "capabilities" | "sendTurn" | "onEvent" | "respondToRequest" | "interruptTurn"> &
  Partial<Pick<ProviderAdapter, "closeSession">>;

export interface CheckTurnReport {
  /** The engine did not start the turn: what it threw. */
  startError: unknown;
  /** The turn ended (turn.completed) and said it succeeded. */
  ok: boolean;
  /** Permission asks the turn raised (each was denied). */
  held: string[];
  /** Tools the engine refused by its own rule (turn.completed denials). */
  denials: string[];
  /** Why the turn failed, in the engine's words; null when it did not say. */
  failure: string | null;
  /** Every error message the engine reported, terminal or not. */
  errors: string[];
  timedOut: boolean;
}

/** Run one check turn. Never throws for the engine's failure. */
export async function runCheckTurn(options: {
  adapter: CheckAdapter;
  /** Names the turn's own thread, as `${purpose}-${id}`. */
  purpose: string;
  turn: Omit<SendTurnInput, "threadId">;
  denial: string;
  timeoutMs: number;
}): Promise<CheckTurnReport> {
  const { adapter } = options;
  const threadId = `${options.purpose}-${newId()}`;
  const report: CheckTurnReport = { startError: null, ok: false, held: [], denials: [], failure: null, errors: [], timedOut: false };
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const onEvent = (event: RuntimeEvent) => {
    if (event.threadId !== threadId) return;
    if (event.type === "request.opened" && event.requestId) {
      if (event.requestType === "permission" && !event.questions?.length) report.held.push(event.tool);
      void adapter.respondToRequest(threadId, event.requestId, { behavior: "deny", message: options.denial }).catch(() => "unavailable");
    } else if (event.type === "turn.completed") {
      report.ok = event.ok;
      report.denials.push(...(event.denials ?? []));
      if (!event.ok && !report.held.length && !report.denials.length) {
        report.failure = event.stopReason ? `The check's turn failed: ${event.stopReason}` : "The check's turn failed.";
      }
      if (!event.ok && event.stopReason) report.errors.push(event.stopReason);
      settle();
    } else if (event.type === "runtime.error") {
      report.errors.push(event.message);
      if (event.terminal) {
        report.failure = `The check's turn failed: ${event.message}`;
        settle();
      }
    } else if (event.type === "session.exited") {
      report.failure ??= event.reason ? `The engine ended the check's session: ${event.reason}` : null;
      if (event.reason) report.errors.push(event.reason);
      settle();
    }
  };
  const unsubscribe = adapter.onEvent(onEvent);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    try {
      await adapter.sendTurn({ ...options.turn, threadId });
    } catch (error) {
      report.startError = error;
      return report;
    }
    await Promise.race([settled, new Promise<void>((resolve) => {
      timer = setTimeout(() => { report.timedOut = true; resolve(); }, options.timeoutMs);
      timer.unref?.();
    })]);
    if (report.timedOut) await adapter.interruptTurn(threadId).catch(() => {});
    return report;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    await adapter.closeSession?.(threadId).catch(() => {});
  }
}

/** How long a check's folder is tried for: longer than the drivers give a
 * closed engine to exit by itself (5 s). */
const FOLDER_REMOVAL_MS = 8_000;

/** Remove a check's temporary folder. The engine is told to close when its
 * turn ends but may still be exiting, in this folder, and Windows refuses to
 * remove a running process's working folder (EPERM, EBUSY). What the check
 * found never depends on the removal. The waits are here and not rm's own
 * maxRetries, which starts again at every folder level: checks run one after
 * another, so a folder that stays held must not hold the next one for minutes. */
export async function removeCheckFolder(dir: string, forMs = FOLDER_REMOVAL_MS): Promise<void> {
  const until = Date.now() + forMs;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const held = ["EPERM", "EBUSY", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "");
      if (!held || Date.now() >= until) {
        console.warn(`[check] could not remove the temporary folder ${dir}: ${errorMessage(error)}`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** A thrown value in words. */
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
