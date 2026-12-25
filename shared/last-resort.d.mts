/** What the last resort caught since the process began to serve. */
export interface CaughtErrors {
  count: number;
  /** When the last one was caught, ISO 8601. */
  lastAt: string | null;
  /** The last one in one line, with no stack. */
  last: string | null;
}

export interface LastResort {
  caught(): CaughtErrors;
  /** Let errors end the process again, for one that is stopping. */
  release(): void;
}

export function installLastResort(options?: {
  log?: (line: string) => void;
  /** Takes what is private out of a message for `last`; without it the message
   * is left out. */
  redact?: (text: string) => string;
}): LastResort;
