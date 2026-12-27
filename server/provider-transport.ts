// How the owner's own API providers ("Add provider") reach their address.
//
// HTTPS goes anywhere, and never follows a redirect: the instance's key and
// headers go to its own address only. Plain HTTP is allowed only where
// nothing crosses the internet unencrypted: this computer always, and the
// owner's private network (LAN, tailnet) once they confirmed the warning.
// A name is only as private as the addresses it resolves to, so the check
// is made on the addresses themselves: once when the provider is saved, and
// again on every connection through a lookup hook on the request, which
// checks the very addresses the socket then connects to. A name that
// resolved to a LAN address at save time and to a public one later (DNS
// rebinding) is refused before a byte is sent.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";

import { addressScope, type AddressScope } from "../shared/custom-provider.ts";
import { keyedFetch, RedirectRefused } from "./keyed-fetch.ts";

export interface ResolvedAddress { address: string; family: number }
/** Every address a host name resolves to. Injected in tests: no real DNS. */
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: HostResolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** Where plain HTTP may lead: this computer only, or the owner's private
 * network as well. */
export type PlainHttpReach = "loopback" | "private";

export class ProviderAddressError extends Error {
  /** `public`: an internet address. `network`: an address on the owner's
   * network, for a provider allowed this computer only. `unresolved`: no
   * address at all. */
  readonly reason: "public" | "network" | "unresolved";
  constructor(reason: "public" | "network" | "unresolved", hostname: string) {
    super(reason === "public"
      ? `${hostname} leads to a public internet address. Plain HTTP is allowed only for this computer and private networks (LAN, Tailscale): use HTTPS for it.`
      : reason === "network"
      ? `${hostname} now leads to an address on your network, not this computer. Edit the provider and confirm plain HTTP on your network to use it.`
      : `${hostname} could not be found. Check the address, or use the server's IP address.`);
    this.reason = reason;
    this.name = "ProviderAddressError";
  }
}

const bare = (hostname: string) => hostname.replace(/^\[(.*)\]$/, "$1");

function allowed(scope: AddressScope | null, reach: PlainHttpReach): boolean {
  return scope === "loopback" || (reach === "private" && scope === "private");
}

/** Where a plain-HTTP host leads, from every address it resolves to: this
 * computer when all of them are loopback, the private network when all of
 * them are loopback or private. Throws ProviderAddressError for a host
 * with any public address, or none. */
export async function plainHttpScope(hostname: string, resolve: HostResolver = systemResolver): Promise<PlainHttpReach> {
  const literal = addressScope(hostname);
  if (literal) {
    if (literal === "public") throw new ProviderAddressError("public", hostname);
    return literal;
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(bare(hostname));
  } catch {
    throw new ProviderAddressError("unresolved", hostname);
  }
  if (!addresses.length) throw new ProviderAddressError("unresolved", hostname);
  const scopes = addresses.map((entry) => addressScope(entry.address));
  if (scopes.some((scope) => scope !== "loopback" && scope !== "private")) throw new ProviderAddressError("public", hostname);
  return scopes.every((scope) => scope === "loopback") ? "loopback" : "private";
}

/** The lookup the socket uses: every address the name resolves to must be
 * within `reach`, or the connection is never made. */
function guardedLookup(reach: PlainHttpReach, resolve: HostResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then((addresses) => {
      const family = options.family === 4 || options.family === 6 ? options.family : 0;
      const usable = addresses.filter((entry) => !family || entry.family === family);
      if (!usable.length) throw new ProviderAddressError("unresolved", hostname);
      const scopes = addresses.map((entry) => addressScope(entry.address));
      if (scopes.some((scope) => scope !== "loopback" && scope !== "private")) throw new ProviderAddressError("public", hostname);
      if (scopes.some((scope) => !allowed(scope, reach))) throw new ProviderAddressError("network", hostname);
      if (options.all) callback(null, usable);
      else callback(null, usable[0]!.address, usable[0]!.family);
    }).catch((error: Error) => callback(error as NodeJS.ErrnoException, ""));
  };
}

/** An own provider's address is typed in its form. */
const ADDRESS_IS_A_SETTING = "If the new address is right, change the address in the settings.";

const NULL_BODY = new Set([101, 204, 205, 304]);

/** `fetch` over plain HTTP that connects only within `reach`, follows no
 * redirect, and streams the answer body as it arrives. */
export function plainHttpFetch(reach: PlainHttpReach, resolve: HostResolver = systemResolver): typeof fetch {
  return (input, init = {}) => new Promise<Response>((settle, fail) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "http:") return fail(new TypeError("This connection carries plain HTTP only."));
    const literal = addressScope(url.hostname);
    if (literal && !allowed(literal, reach)) return fail(new ProviderAddressError(literal === "public" ? "public" : "network", url.hostname));
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return fail(signal.reason);
    const method = (init.method ?? "GET").toUpperCase();
    const body = init.body === undefined || init.body === null ? undefined : String(init.body);
    const headers: Record<string, string> = Object.fromEntries(new Headers(init.headers));
    // The body is passed on as it comes, so it must not be compressed.
    headers["accept-encoding"] = "identity";
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    let response: IncomingMessage | undefined;
    const request = httpRequest({
      host: bare(url.hostname), port: url.port || 80, path: `${url.pathname}${url.search}`, method, headers, agent: false,
      lookup: guardedLookup(reach, resolve),
    });
    const onAbort = () => {
      request.destroy(signal!.reason);
      response?.destroy(signal!.reason);
      fail(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => signal?.removeEventListener("abort", onAbort);
    request.on("error", (error) => {
      done();
      if (signal?.aborted) return fail(signal.reason);
      // A refused address says why; anything else fails as fetch does.
      fail(error instanceof ProviderAddressError ? error : new TypeError("fetch failed", { cause: error }));
    });
    request.on("response", (answer) => {
      response = answer;
      answer.on("close", done);
      const status = answer.statusCode ?? 0;
      if (status >= 300 && status < 400 && answer.headers.location) {
        answer.resume();
        request.destroy();
        return fail(new RedirectRefused(ADDRESS_IS_A_SETTING));
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(answer.headers)) {
        if (Array.isArray(value)) for (const one of value) responseHeaders.append(key, one);
        else if (value !== undefined) responseHeaders.set(key, value);
      }
      const stream = NULL_BODY.has(status) || method === "HEAD" ? null : Readable.toWeb(answer) as ReadableStream<Uint8Array>;
      if (!stream) answer.resume();
      settle(new Response(stream, { status, statusText: answer.statusMessage ?? "", headers: responseHeaders }));
    });
    request.end(body);
  });
}

/** The `fetch` an own provider at `url` uses: HTTPS through the platform's
 * fetch without redirects, plain HTTP through plainHttpFetch. */
export function providerFetch(url: string, reach: PlainHttpReach, resolve: HostResolver = systemResolver): typeof fetch {
  if (new URL(url).protocol === "http:") return plainHttpFetch(reach, resolve);
  return async (input, init) => {
    try {
      return await keyedFetch(input, init);
    } catch (error) {
      throw error instanceof RedirectRefused ? new RedirectRefused(ADDRESS_IS_A_SETTING, { cause: error }) : error;
    }
  };
}
