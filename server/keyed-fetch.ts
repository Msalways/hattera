/** A service answered a request that carries a key with a redirect. The text
 * is for the person, and names no address: a bot may read it too. */
export class RedirectRefused extends Error {
  constructor(options?: ErrorOptions) {
    super("The service sent this request on to another address (a redirect). Hattera does not follow one with a key. "
      + "If the new address is right, change the address in the settings.", options);
    this.name = "RedirectRefused";
  }
}

/** The one `fetch` for a request that carries a configured key. A key belongs
 * to the address it was configured for, so a redirect is an error here,
 * whatever header holds the key. */
export const keyedFetch: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, { ...init, redirect: "error" });
  } catch (error) {
    // The platform says "fetch failed" and names the reason only as the cause.
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof Error && cause.message === "unexpected redirect") throw new RedirectRefused({ cause: error });
    throw error;
  }
};
