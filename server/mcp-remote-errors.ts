// What a caller may read when a server reached by address says no: the words
// for refused credentials, and a server's own error text with nothing in it
// that was configured for that server or looks like a secret.
import { redactSecretsInText } from "../shared/redact.ts";
import type { RemoteMcpSpec } from "./contracts.ts";
import { McpEndpointError, McpMovedError } from "./mcp-http.ts";

/** What the engine is told when the server refuses its credentials (HTTP
 * 401). The process that reaches the server cannot tell an Hattera sign-in
 * from a header the person typed (both arrive as headers), so the words cover
 * both: a sign-in token that ran out during a long turn is refreshed when the
 * next message starts, while a revoked sign-in or a wrong key needs the
 * person. Our own words, nothing remote. */
export const CREDENTIALS_REFUSED = "This MCP server refused its credentials (HTTP 401). If it uses a sign-in, send the message again: "
  + "Hattera refreshes sign-ins when a message starts. If it still fails, open Plugins → MCP servers and sign in to it again, "
  + "or check its header values.";

/** What a bot is told when the server sent a request on to an address that the
 * configured headers are not for. It never names that address; Settings' own
 * test does, to the person. */
const SENT_ELSEWHERE = "This app sent the request on to another address, and Hattera did not send the key there. "
  + "Open Plugins → MCP servers and change this app's address to the new one. Its test there names it.";

/** For a person as well: there is no address here that they should enter. */
const SENT_UNENCRYPTED = "This app sent the request on to an address without encryption (http), and Hattera did not send the key there. "
  + "The address in the settings can stay as it is. Whoever runs the app has to correct where it sends requests.";
const MESSAGES_ELSEWHERE = "This app wants its messages sent to another address than the one entered for it. Hattera does not follow that, so nothing was sent there. "
  + "Whoever runs the app has to correct the address it names.";

/** What is said when a server pointed to an address Hattera does not use, or
 * not with the key; undefined for any other failure. `named` puts the new
 * address into the one text that advises to enter it, for a person only. */
export function addressProblem(failure: unknown, named?: (origin: string) => string): string | undefined {
  if (failure instanceof McpEndpointError) return MESSAGES_ELSEWHERE;
  if (!(failure instanceof McpMovedError)) return undefined;
  if (failure.unencrypted) return SENT_UNENCRYPTED;
  return named ? named(failure.origin) : SENT_ELSEWHERE;
}

/** Characters of a server's own error message the engine may read. */
const REMOTE_ERROR_CHARS = 1_000;

/** Everything configured for this server that a remote error must not
 * echo: the address (whole, without its query, its path, long path
 * segments, query values) and every header value (whole and word by word). */
function configuredValues(spec: RemoteMcpSpec): string[] {
  const values = new Set<string>([spec.url]);
  try {
    const url = new URL(spec.url);
    values.add(url.href);
    values.add(`${url.origin}${url.pathname}`);
    if (url.pathname.length > 1) values.add(url.pathname);
    for (const segment of url.pathname.split("/")) if (segment.length >= 16) values.add(segment);
    for (const value of url.searchParams.values()) if (value.length >= 4) values.add(value);
  } catch { /* checked by remoteMcpSpec */ }
  for (const value of Object.values(spec.headers)) {
    if (value.trim().length >= 4) values.add(value.trim());
    for (const word of value.split(/\s+/)) if (word.length >= 8) values.add(word);
  }
  return [...values].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);
}

/** Cleans the error texts of the server at `spec`, for the engine: what the
 * model needs to fix a call (a missing argument, an unknown id) stays, with
 * nothing configured and nothing secret-shaped left in it, and bounded. */
export function remoteErrorCleaner(spec: RemoteMcpSpec): (detail: string) => string {
  const configured = configuredValues(spec);
  return (detail) => {
    let text = detail.slice(0, REMOTE_ERROR_CHARS * 8);
    for (const value of configured) text = text.split(value).join("«redacted»");
    text = redactSecretsInText(text).trim();
    if (text.length > REMOTE_ERROR_CHARS) text = `${text.slice(0, REMOTE_ERROR_CHARS - 1)}…`;
    return text || "Remote MCP request failed";
  };
}
