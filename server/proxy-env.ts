// How a program that connects to an app, or to this server, uses the person's
// network proxy. The variables are the usual ones; what differs between
// programs is how they treat this computer and plain http.

type Env = Readonly<Record<string, string | undefined>>;

const PROXIES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** Never sent through a proxy. Curl exempts this computer on its own, but
 * Node's env-proxy mode does not, and neither does Claude Code
 * (code.claude.com/docs/en/network-config): what is sent to a local address
 * would leave this computer, and not arrive. Node matches an IPv6 host in its
 * bracketed form; the bare "::1" is for tools that read it so. */
const LOOPBACK = ["localhost", "127.0.0.1", "::1", "[::1]"];

/** The person's exemptions with this computer added, when `env` names a proxy.
 * One list under both spellings, since either may be the one that is read. */
export function directLoopback(env: Env): { NO_PROXY: string; no_proxy: string } | undefined {
  if (![...PROXIES, "ALL_PROXY", "all_proxy"].some((name) => env[name])) return undefined;
  const own = [env.no_proxy, env.NO_PROXY].flatMap((list) => (list ?? "").split(/[\s,]+/)).filter(Boolean);
  // "*" exempts everything, and for some programs only when it stands alone.
  const list = own.includes("*") ? "*" : [...new Set([...own, ...LOOPBACK])].join(",");
  return { NO_PROXY: list, no_proxy: list };
}

/** The settings of a Node program of Hattera's that connects to `url`.
 *
 * Node's fetch ignores the proxy variables unless NODE_USE_ENV_PROXY is set,
 * and that switch is on only for an https:// address. On Node 24 (CI, the
 * Cloud image, Electron 43) a plain http:// request through an env proxy
 * hangs: it never reaches the proxy and ignores its own AbortSignal, so an
 * http:// server would never answer. An https:// request goes through the
 * proxy's CONNECT tunnel and works. For an http:// address the switch is
 * turned off ("0") whenever a proxy, or the switch itself, could otherwise
 * reach the program; it then sends that request to HTTP_PROXY itself
 * (plainHttpProxyFetch in mcp-http.ts), loopback and NO_PROXY excepted. */
export function nodeProxyEnv(env: Env, url: string): Record<string, string> {
  const proxied = PROXIES.some((name) => env[name]);
  if (new URL(url).protocol !== "https:") return proxied || env.NODE_USE_ENV_PROXY ? { NODE_USE_ENV_PROXY: "0" } : {};
  return proxied ? { NODE_USE_ENV_PROXY: env.NODE_USE_ENV_PROXY || "1", ...directLoopback(env) } : {};
}
