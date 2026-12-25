// The environment of every program this server starts that is not an engine.
//
// Do not hand a child `process.env`, whole or as a copy with some names taken
// out. This server's environment holds the owner's saved provider keys
// (syncCredentialEnv in config.ts writes them there), the desktop app's own
// credentials and whatever the launching shell had. A list of names to take
// out misses the next one, and a caller that forgets the list hands over
// everything: a project's setup command, a file a bot can write, got every
// saved key that way. So the environment is built up from the terminal's
// allow-list (terminal/env.ts), and what a program needs on top is named at
// the place that starts it.
//
// `pnpm check:child-env` (scripts/check-child-env.mjs) fails the build for a
// start under server/ that does not come through here.
//
// Names are compared whole, never by prefix: shared/product-compat.mjs
// renames HATTERA_* to OMB_* when a process loads, so a rule about a prefix
// says something different before and after.
import { homedir } from "node:os";

import { ownerAccount, terminalEnv, type OwnerAccount } from "./terminal/env.ts";

/** For a program started by itself, not through the login shell: nothing
 * rebuilds its PATH, so it is found on the server's, and it keeps its files
 * (settings, sign-ins, caches) in the server's HOME. */
export const DIRECT = ["PATH", "HOME"] as const;

/** What a program needs to reach the owner's desktop on Linux: an opener, a
 * sleep inhibitor, the computer driver. Unset elsewhere. */
export const DESKTOP_SESSION = [
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE", "XDG_DATA_DIRS", "XDG_DATA_HOME", "XDG_CONFIG_DIRS", "XDG_CONFIG_HOME", "DESKTOP_SESSION", "BROWSER",
] as const;

/** Where the docker, podman and ssh clients find their daemon, and the
 * owner's SSH agent for one reached over SSH. For those clients only: what
 * runs in the container gets none of it (cuaExecArgs names its variables). */
export const CONTAINER_CLIENT = [
  "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_API_VERSION",
  "CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINER_SSHKEY", "CONTAINERS_CONF", "CONTAINERS_STORAGE_CONF", "CONTAINERS_REGISTRIES_CONF", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK",
] as const;

/** How a program reaches the internet from behind the owner's proxy, with its
 * certificates. A proxy's address can hold a password, so this is for
 * programs whose work is to reach the network and which Hattera chose: an
 * install, a download, Caddy, an image pull, Tailscale. Never for a command a
 * repository or a bot names, nor for a configured MCP server: those get what
 * the owner's login profile or the server's own entry gives them. */
export const NETWORK = [
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  // Node's own fetch reads the proxy names only with this one set.
  "NODE_USE_ENV_PROXY",
] as const;

/** How npm reaches its registry when the owner says so by variable: which one,
 * through which proxy, with which certificates, and which settings files.
 * Those files may hold a sign-in, as the one under HOME does, which npm reads
 * anyway. Never a token's own variable. */
export const NPM_SETTINGS = [
  "npm_config_registry", "NPM_CONFIG_REGISTRY", "npm_config_userconfig", "NPM_CONFIG_USERCONFIG", "npm_config_globalconfig", "NPM_CONFIG_GLOBALCONFIG",
  "npm_config_cafile", "NPM_CONFIG_CAFILE", "npm_config_proxy", "NPM_CONFIG_PROXY", "npm_config_https_proxy", "NPM_CONFIG_HTTPS_PROXY",
  "npm_config_noproxy", "NPM_CONFIG_NOPROXY",
] as const;

export interface ChildEnvOptions {
  /** Names to take from the server's environment besides the allow-list,
   * each one written out. A credential is never one of them. */
  pass?: readonly string[];
  /** Variables the caller sets. Never a copy of an environment. */
  set?: Readonly<Record<string, string | undefined>>;
  /** The environment the names are read from; tests give their own. */
  source?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  account?: OwnerAccount;
}

/** The account, or what can be said of one the system does not list: a
 * container may run as a user number with no entry, and its programs must
 * still start. */
function account(source: NodeJS.ProcessEnv): OwnerAccount {
  try {
    return ownerAccount();
  } catch {
    return { username: source.USER ?? "", homedir: homedir(), shell: null };
  }
}

/** The allow-list, the names passed on, and what the caller sets, in that
 * order. */
export function childEnv(options: ChildEnvOptions = {}): NodeJS.ProcessEnv {
  const source = options.source ?? process.env;
  const platform = options.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = terminalEnv(source, platform, options.account ?? account(source));
  // Windows names are the same in any case, and a child given both `Path`
  // and `PATH` gets either.
  const sameName = (names: string[], name: string) => (platform === "win32" ? names.find((other) => other.toUpperCase() === name.toUpperCase()) : names.find((other) => other === name));
  const put = (name: string, value: string | undefined) => {
    const old = sameName(Object.keys(env), name);
    if (old !== undefined) delete env[old];
    if (value !== undefined) env[name] = value;
  };
  for (const name of options.pass ?? []) {
    const from = sameName(Object.keys(source), name);
    if (from !== undefined && source[from] !== undefined) put(name, source[from]);
  }
  for (const [name, value] of Object.entries(options.set ?? {})) put(name, value);
  return env;
}
