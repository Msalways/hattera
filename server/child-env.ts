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
// What a program gets besides the allow-list follows from what it is:
// - a project's command (setup, a check, Try it): what a build tool needs to
//   find its tools and to reach the network, and never a credential
//   (PROJECT_COMMAND). A token or an SSH agent a project needs is the owner's
//   to export in the login profile, or to keep in the tool's own settings.
// - Hattera's own program: what that one needs to do its work, named where it
//   is started.
// - a configured MCP server: what finds the program and what it reaches the
//   network by (CONFIGURED_SERVER), the desktop session unless the turn is
//   confined, as if the person had started it in a terminal; never a token of
//   the shell. What its own entry sets comes first.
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
 * certificates. For programs whose work is to reach the network (an install,
 * a download, Caddy, an image pull, Tailscale) and for a project's commands,
 * which install packages, and for a configured MCP server. A proxy's address
 * can hold a password, so nothing else gets it, and what such a server says is
 * cleaned of it (mcp-remote-errors.ts, proxyCleaner). */
export const NETWORK = [
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  // Node's own fetch reads the proxy names only with this one set.
  "NODE_USE_ENV_PROXY",
  // Certificates from the system's own store, for Node.
  "NODE_USE_SYSTEM_CA",
] as const;

/** Where a tool lives, or its cache: a version manager's shim, npx or a build
 * finds the rest of itself by these. A command in the sandbox may read what
 * they name (workspaces/readable-places.ts). */
export const TOOL_HOMES = [
  "NVM_DIR", "FNM_DIR", "FNM_MULTISHELL_PATH", "VOLTA_HOME", "ASDF_DIR", "ASDF_DATA_DIR", "MISE_DATA_DIR", "PNPM_HOME", "BUN_INSTALL", "DENO_DIR", "COREPACK_HOME", "PLAYWRIGHT_BROWSERS_PATH",
  "PYENV_ROOT", "RBENV_ROOT", "GEM_HOME", "GOROOT", "GOMODCACHE", "RUSTUP_HOME", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "PUB_CACHE", "DOTNET_ROOT", "NUGET_PACKAGES", "VIRTUAL_ENV", "CONDA_PREFIX",
  "HOMEBREW_PREFIX", "HOMEBREW_CELLAR", "HOMEBREW_REPOSITORY",
] as const;

/** The same, passed on only: what they name can hold more than the tool, a
 * sign-in too, so the sandbox opens none of it. */
export const TOOL_SETTINGS = [
  "GOPATH", "CARGO_HOME", "SDKMAN_DIR", "GRADLE_USER_HOME", "GRADLE_HOME", "MAVEN_HOME", "M2_HOME",
  "NODENV_ROOT", "GOENV_ROOT", "JENV_ROOT", "PROTO_HOME", "NPM_CONFIG_PREFIX", "npm_config_prefix",
  // Windows, where no login profile sets them again.
  "NVM_HOME", "NVM_SYMLINK", "SCOOP", "ChocolateyInstall",
  // Which of Apple's tools are in use; workspaces/apple-tools.ts finds them.
  "DEVELOPER_DIR", "SDKROOT", "TOOLCHAINS",
] as const;

/** What a project's command gets besides the allow-list. HOME is the one
 * Hattera runs with, not the account's: a container or a service that sets
 * its own keeps the owner's .npmrc, .gitconfig and caches there. PATH is the
 * login shell's to build (workspaces/checks.ts). */
export const PROJECT_COMMAND = ["HOME", ...NETWORK, ...TOOL_HOMES, ...TOOL_SETTINGS] as const;

/** What a configured MCP server gets besides the allow-list and its own entry.
 * PATH is the one configured programs are found on (env-path.ts). */
export const CONFIGURED_SERVER = [...DIRECT, ...NETWORK, ...TOOL_HOMES, ...TOOL_SETTINGS] as const;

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
  const key = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const put = (name: string, value: string | undefined) => {
    for (const other of Object.keys(env)) if (key(other) === key(name)) delete env[other];
    if (value !== undefined) env[name] = value;
  };
  // Where a copied environment holds two spellings the later one counts, as
  // in terminalEnv: it is what was set over the copy.
  const values = new Map(Object.entries(source).filter(([, value]) => value !== undefined).map(([name, value]) => [key(name), value]));
  // The lists name some variables in two spellings, which Linux and macOS
  // keep apart. On Windows they are one, and the child gets the first listed.
  const passed = new Set<string>();
  for (const name of options.pass ?? []) {
    if (passed.has(key(name))) continue;
    passed.add(key(name));
    if (values.has(key(name))) put(name, values.get(key(name)));
  }
  for (const [name, value] of Object.entries(options.set ?? {})) put(name, value);
  return env;
}
