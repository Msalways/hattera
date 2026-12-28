/** Windows refuses to rename or delete a file something still holds open,
 * with EPERM/EBUSY/EACCES rather than a clear "in use": a program that has
 * just ended, in its folder too, or an antivirus scan of a brand-new
 * executable. Retry briefly; persistent refusals still fail. */
export function transientWindowsFileError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOTEMPTY";
}

export interface RetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Retry a filesystem step on the transient Windows refusals above, with
 * growing delays (default: 8 tries, 0.25 s → 2 s, about 10 s in total).
 * Anything else, and the final failure, surface unchanged. */
export async function retryOnWindowsFileLock<T>(step: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 8;
  const sleep = options.sleep ?? wait;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= attempts || !transientWindowsFileError(error)) throw error;
      await sleep(Math.min(2_000, (options.delayMs ?? 250) * 2 ** (attempt - 1)));
    }
  }
}
