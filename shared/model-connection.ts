// A turn that ended because the connection to its model was lost. The server
// writes the sentence, which names the side that did not answer; the app
// reads it back to say it in the reader's language. The phones read the
// words as they are.

/** `no-answer`: nothing came. `cut`: the answer had begun. `silent`: the
 * connection stood, and nothing came for as long as Hattera waits. */
export type ModelConnectionLoss = "no-answer" | "cut" | "silent";

export interface LostModelConnection {
  loss: ModelConnectionLoss;
  /** The provider, as the person knows it. */
  name: string;
  /** Tools ran before it, and what they did stands. */
  stepsRan: boolean;
}

const WORDS: Record<ModelConnectionLoss, string> = {
  "no-answer": " did not answer: the connection failed.",
  cut: " stopped in the middle of its answer: the connection was lost.",
  silent: " sent nothing for too long, so Hattera stopped waiting.",
};
const STEPS_RAN = " The steps before it already ran, so ask only for what's left.";

/** `detail`: the technical reason, for whoever looks for the cause. */
export function lostModelConnectionText({ loss, name, stepsRan }: LostModelConnection, detail: string): string {
  return `${name}${WORDS[loss]}${stepsRan ? STEPS_RAN : ""} (${detail})`;
}

export function readLostModelConnection(text: string): LostModelConnection | null {
  for (const loss of Object.keys(WORDS) as ModelConnectionLoss[]) {
    const at = text.indexOf(WORDS[loss]);
    if (at < 1) continue;
    const rest = text.slice(at + WORDS[loss].length);
    if (rest.startsWith(" (") || rest.startsWith(`${STEPS_RAN} (`)) return { loss, name: text.slice(0, at), stepsRan: rest.startsWith(STEPS_RAN) };
  }
  return null;
}
