// The hand-off tools ask every sender what the request leaves open
// (server/routing/decisions.ts). A scripted bot that has nothing open says so
// here, so each script names only what its test is about.

/** A tool call's arguments as a scripted bot sends them: with an empty list of
 * decisions where the tool needs one and the script gives none. */
export function handoffArgs<T>(tool: string, args: T): T {
  if (!args || typeof args !== "object") return args;
  if (["coordinate_bots", "delegate_bot", "send_to_bot"].includes(tool)) return { decisions: [], ...args };
  if (tool !== "delegate") return args;
  const { brief } = args as { brief?: unknown };
  return brief && typeof brief === "object" ? { ...args, brief: { decisions: [], ...brief } } : args;
}
