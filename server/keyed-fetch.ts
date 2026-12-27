/** The one `fetch` for a request that carries a configured key. A key belongs
 * to the address it was configured for, so a redirect is an error here,
 * whatever header holds the key. */
export const keyedFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });
