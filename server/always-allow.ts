// Narrowing a conversation's "always allowed" tools (ui-plan 3.9): the owner
// removes entries from Settings, Permissions and safety. A thread PATCH may
// only take entries away; adding one stays with the approval card it came
// from (POST /api/bots/:id/always-allow), which checks who may approve it.

export type NarrowedAllowList = { ok: true; list: string[] } | { ok: false; status: 400 | 403; error: string };

/** The requested list when it is a list of strings and every entry is already
 * allowed in the conversation (`current`, its own list or its bot's). */
export function narrowAlwaysAllow(current: readonly string[] | undefined, requested: unknown): NarrowedAllowList {
  if (!Array.isArray(requested) || requested.some((key) => typeof key !== "string")) {
    return { ok: false, status: 400, error: "alwaysAllow must be a list of tool keys" };
  }
  const allowed = new Set(current ?? []);
  if (requested.some((key) => !allowed.has(key))) {
    return { ok: false, status: 403, error: "A conversation's always allowed list can only be narrowed here. Allow a tool from its approval card." };
  }
  return { ok: true, list: [...new Set(requested as string[])] };
}
