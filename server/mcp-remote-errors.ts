// What a caller may read when a configured server says no: the words for
// refused credentials, and a server's own error text with nothing in it that
// was configured for that server or looks like a secret.
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

import { redactSecretsInText } from "../shared/redact.ts";
import type { McpServerSpec, RemoteMcpSpec, StdioMcpSpec } from "./contracts.ts";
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
const SENT_UNENCRYPTED = "This app sent the request on to an address without encryption (http), and Hattera did not follow it. "
  + "Whoever runs the app has to correct where it sends requests.";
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

/** What an error of a server that is a program must not echo: the values of its
 * environment, and its arguments, also what stands after a `=` or right after
 * an option of one letter (`-pSECRET`). Shorter ones could be any word. The name
 * of a file or folder that is there may stay: a model needs the path it got
 * wrong. */
function programValues(spec: StdioMcpSpec): string[] {
  const values = [
    ...Object.values(spec.env).filter((value) => value.length >= 4),
    ...spec.args.flatMap((arg) => [arg, arg.slice(arg.indexOf("=") + 1), /^-[a-z]/i.test(arg) ? arg.slice(2) : ""]).filter((value) => value.length >= 8),
  ];
  return [...new Set(values.map((value) => value.trim()))].filter((value) => value.length >= 4 && !(isAbsolute(value) && existsSync(value)));
}

/** For what a program writes, one line of JSON at a time: takes out what stands
 * in the address of the proxy it was given (`env`). */
export const proxyCleaner = (env: NodeJS.ProcessEnv): ((line: string) => string) =>
  addressCleaner(Object.entries(env).flatMap(([name, address]) => (address && /^(?:https?|all)_proxy$/i.test(name) ? [address] : [])));

/** Every address in what is configured for a program. */
const addressesIn = (spec: StdioMcpSpec): string[] => [...Object.values(spec.env), ...spec.args].flatMap((value) => value.match(/[\w+.-]+:\/\/[^\s"']+/g) ?? []);

/** Takes out the name and password in these addresses: as the pair they are in
 * an address, as a request's header has them, and the password alone. That one
 * only when it cannot be part of ordinary text or a number, eight characters
 * and not digits alone, since an answer is cleaned as well. */
function addressCleaner(addresses: string[]): (line: string) => string {
  const secrets = new Set<string>();
  for (const address of addresses) {
    const held = /^(?:[\w+.-]+:\/\/)?([^/?#]+)@/.exec(address)?.[1];
    if (!held) continue;
    let plain = held;
    try { plain = decodeURIComponent(held); } catch { /* not written the way of an address */ }
    for (const pair of [held, plain]) {
      const password = pair.slice(pair.indexOf(":") + 1);
      // A name alone may be a token, and is judged like a password.
      if (pair.includes(":")) for (const value of [pair, Buffer.from(pair).toString("base64")]) secrets.add(value);
      if (password.length >= 8 && /[^\d.eE+-]/.test(password)) secrets.add(password);
    }
  }
  if (!secrets.size) return (line) => line;
  const written = [...new Set([...secrets].flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  // Never from the second half of an escape such as \n on: the line would not be JSON.
  const found = new RegExp(`(?<!(?<!\\\\)(?:\\\\\\\\)*\\\\)(?:${written.map((value) => value.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join("|")})`, "g");
  return (line) => (written.some((value) => line.includes(value)) ? line.replace(found, "«redacted»") : line);
}

/** Everything configured for this server that a remote error must not
 * echo: the address (whole, without its query, its path, long path
 * segments, query values) and every header value (whole and word by word). */
function addressValues(spec: RemoteMcpSpec): string[] {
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
  return [...values].filter((value) => value.length >= 4);
}

/** Cleans the error texts of the server that is `spec`, for the engine: what the
 * model needs to fix a call (a missing argument, an unknown id) stays, with
 * nothing configured and nothing secret-shaped left in it, and bounded. */
export function remoteErrorCleaner(spec: McpServerSpec): (detail: string) => string {
  const configured = ("url" in spec ? addressValues(spec) : programValues(spec)).sort((a, b) => b.length - a.length);
  const cleanAddresses = addressCleaner("url" in spec ? [] : addressesIn(spec));
  return (detail) => {
    let text = detail.slice(0, REMOTE_ERROR_CHARS * 8);
    for (const value of configured) text = text.split(value).join("«redacted»");
    text = cleanAddresses(text);
    text = redactSecretsInText(text).trim();
    if (text.length > REMOTE_ERROR_CHARS) text = `${text.slice(0, REMOTE_ERROR_CHARS - 1)}…`;
    return text || "Remote MCP request failed";
  };
}
