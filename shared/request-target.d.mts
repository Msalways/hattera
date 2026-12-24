/** The request's target as a URL on the origin of `base`, or null when it is not
 * one. Never throws. */
export function readRequestTarget(target: string | undefined, base?: string): URL | null;
/** The body of the 400 every listener answers when the target is null. */
export const INVALID_REQUEST_TARGET: { readonly error: string };
