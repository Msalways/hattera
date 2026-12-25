// The Enter key in the terminal of `hattera serve`: a press gives a fresh
// sign-in link, and the server names that way in only while it works. This
// listens for the key and follows whether it reaches this process.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { EnterState } from "./serving-cli.ts";
import { terminalForeground } from "./terminal-foreground.ts";

/** How often a serve that runs in the background looks whether it was brought
 * to the front: `fg` on a job that is already running sends no signal. */
const FOREGROUND_CHECK_MS = 5_000;

export interface EnterWatch {
  state(): EnterState;
  close(): void;
}

/** Starts listening, and settles once the first state is told. */
export async function watchEnter(options: {
  input: Readable;
  /** Both input and output are a terminal; otherwise there is no key to press. */
  terminal: boolean;
  /** Told each change. The other side starts out not knowing. */
  tell(state: EnterState): void;
  onEnter(): void;
  foreground?: () => Promise<EnterState>;
  checkMs?: number;
}): Promise<EnterWatch> {
  const { input, tell, foreground = terminalForeground, checkMs = FOREGROUND_CHECK_MS } = options;
  let state: EnterState = "unknown";
  // An input that ended (Ctrl+D) stays ended, also when the server restarts
  // itself in this same process.
  if (!options.terminal || input.readableEnded || input.destroyed) {
    state = "off";
    tell(state);
    return { state: () => state, close: () => undefined };
  }
  const lines = createInterface({ input, terminal: false });
  lines.pause();
  let open = true;
  let looks = 0;
  let nextLook: ReturnType<typeof setTimeout> | undefined;
  const become = (next: EnterState) => {
    // Reading a terminal from the background would stop this whole job.
    if (open) { if (next === "off") lines.pause(); else lines.resume(); }
    if (next === state) return;
    state = next;
    tell(state);
  };
  const look = async () => {
    clearTimeout(nextLook);
    const mine = ++looks;
    const seen = await foreground();
    if (mine !== looks || !open) return;
    become(seen);
    if (seen === "off") {
      nextLook = setTimeout(() => { void look(); }, checkMs);
      nextLook.unref();
    }
  };
  // Stopped with Ctrl+Z and continued, in front or in the background.
  const onContinue = () => {
    become("unknown");
    lines.pause();
    void look();
  };
  // Enter that arrives proves that it does, also where the system could not say.
  lines.on("line", () => { become("on"); options.onEnter(); });
  // Ctrl+D ends the input: from then on Enter does nothing.
  lines.on("close", () => {
    open = false;
    clearTimeout(nextLook);
    process.removeListener("SIGCONT", onContinue);
    become("off");
  });
  process.on("SIGCONT", onContinue);
  await look();
  return { state: () => state, close: () => lines.close() };
}
