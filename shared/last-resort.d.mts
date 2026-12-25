/** What is kept of an error nothing caught, for the next start to report. */
export interface CaughtError {
  /** ISO 8601. */
  at: string;
  origin: "uncaughtException" | "unhandledRejection";
  /** One line, redacted, no stack. */
  error: string;
}

export interface LastResort {
  /** The process was told to stop: from here an error ends it. */
  release(): void;
}

export function installLastResort(options: {
  record: (caught: CaughtError) => void;
  /** Give the one-line error to a launcher that does not see the output. */
  tellLauncher?: (error: string) => void;
  /** Begin the normal shutdown, which exits by itself when it is done. */
  shutDown: () => void;
  exitCode: number;
  deadlineMs: number;
  redact: (text: string) => string;
  log?: (line: string) => void;
  exit?: (code: number) => void;
}): LastResort;
