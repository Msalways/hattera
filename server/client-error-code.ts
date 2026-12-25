import { MODEL_CHOICE_NEEDED } from "../shared/wire.ts";

/** The codes of thrown errors that a client may be told. Any other one stays
 * in the server: it may be a system or library code nobody outside should read. */
const CLIENT_CODES: ReadonlySet<string> = new Set([
  "guarded_busy", "guarded_branch", "guarded_permissions", "guarded_request_changed", "guarded_request_untracked",
  "outside_workspace", MODEL_CHOICE_NEEDED, "session_ended",
]);

export function clientErrorCode(error: unknown): string | undefined {
  const code: unknown = error && typeof error === "object" ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" && CLIENT_CODES.has(code) ? code : undefined;
}
