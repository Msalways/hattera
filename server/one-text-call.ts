// One plain text call on an engine, always booked: with what the engine
// reports, and with an estimate where it reports nothing, so that no call goes
// uncounted. For Hattera's own short texts (knowledge/extract-route.ts) and for
// helpers (helpers/models.ts).
import type { ProviderInstance, TextGenerationOptions, TextGenerationUsage } from "./contracts.ts";

/** Characters per token for an estimate: fewer than any provider's average
 * for text, so an estimate is never below the real count for typical text. */
export const ESTIMATE_CHARS_PER_TOKEN = 3;
export const estimateTokens = (text: string) => Math.ceil(text.length / ESTIMATE_CHARS_PER_TOKEN);
const counted = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export interface BookedUsage extends TextGenerationUsage {
  /** The engine did not report these tokens; they are a conservative
   * estimate from the prompt and reply sizes. */
  estimated?: true;
}

export type TextCall = (prompt: string, options?: TextGenerationOptions) => Promise<string>;

/** An engine's plain text call on a model that is named: no tools, no session.
 * Undefined when it has none. */
export function namedTextCall(instance: Partial<Pick<ProviderInstance, "generateText" | "generateMemoryText" | "plainText">>): TextCall | undefined {
  return (instance.generateText ?? instance.generateMemoryText ?? instance.plainText)?.bind(instance);
}

export async function oneTextCall(generate: TextCall, prompt: string, options: Omit<TextGenerationOptions, "onUsage"> & { model: string }, book: (usage: BookedUsage) => void): Promise<string> {
  let reported = false;
  let text: string | null = null;
  try {
    text = await generate(prompt, {
      ...options,
      onUsage: (usage) => {
        reported = true;
        // A count the engine left out is estimated, never taken as zero.
        const whole = counted(usage.input) && counted(usage.output);
        book({ ...usage, ...(whole ? {} : {
          input: counted(usage.input) ? usage.input : estimateTokens(prompt),
          output: counted(usage.output) ? usage.output : 0,
          estimated: true as const,
        }) });
      },
    });
    return text;
  } finally {
    // No usage reported (the engine reports none, or the call failed after
    // it was sent): book an estimate from the prompt and the reply.
    if (!reported) book({ model: options.model, input: estimateTokens(prompt), output: text === null ? 0 : estimateTokens(text), estimated: true });
  }
}
