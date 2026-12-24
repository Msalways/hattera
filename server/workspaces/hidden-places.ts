// What a confined command may not read (confine.ts): the two lists.
//
// Closed: the home folder, other disks, shared and other programs' temp
// folders, and the places a system keeps its users' data. A command reads
// there only what is named to it (readable-places.ts).
//
// Secret: what lets its reader act as the owner, or is the owner's private
// correspondence or browsing. It is in the closed home folder already; being
// on this list is what keeps it closed when a folder around it is opened,
// and what a folder the owner adds is checked against.
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";

import type { HiddenPlace } from "./confine.ts";
import { canonicalPath } from "./real-path.ts";

/** Secret, relative to the owner's home folder. */
export const HIDDEN_IN_HOME: readonly string[] = [
  // Keys and signed-in sessions of the system and of cloud accounts.
  ".ssh", ".gnupg", "Library/Keychains", ".local/share/keyrings", ".password-store", ".config/op", ".vault-token",
  ".aws", ".azure", ".config/gcloud", ".kube", ".docker", ".terraform.d",
  // Accounts of code hosts and package registries.
  ".config/gh", ".config/hub", ".config/glab-cli", ".git-credentials", ".config/git/credentials", ".netrc", ".npmrc", ".yarnrc.yml", ".pypirc",
  ".m2/settings.xml", ".m2/settings-security.xml", ".gradle/gradle.properties", ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".pgpass", ".my.cnf",
  // Hattera's settings and keys, and the engines' accounts and chats.
  ".hattera", ".openmausbot", ".opengrokbot", ".claude", ".claude.json", ".codex", ".gemini", ".cline", ".kimi-code", ".pi", ".cursor", ".copilot",
  ".config/opencode", ".local/share/opencode", "Library/Application Support/Claude", "Library/Application Support/Hattera", "Library/Logs/Hattera",
  // What the owner typed, wrote and browsed.
  ".zsh_history", ".zsh_sessions", ".bash_history", ".psql_history", ".node_repl_history", ".python_history",
  "Library/Mail", "Library/Messages", "Library/Cookies", "Library/Safari", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  "Library/Application Support/Arc", "Library/Application Support/BraveSoftware", "Library/Application Support/Microsoft Edge",
  ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
];

/** Secret, outside it. */
const SECRET_PLACES = ["/Library/Keychains", "/Library/Application Support/com.apple.TCC"];

/** Closed beside the home and temp folders. On a Mac that is the whole disk,
 * but for SYSTEM_PLACES, so what an app or a later system keeps somewhere new
 * is closed as well. On Linux what is not shown is not there at all
 * (confine.ts). */
const CLOSED: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  // The last ones are in open places: databases, logs and settings, with
  // passwords among them, of the services Homebrew runs.
  darwin: ["/", "/System/Volumes/Data", "/opt/homebrew/var", "/opt/homebrew/etc", "/usr/local/var", "/usr/local/etc"],
  linux: ["/home", "/root"],
};

/** What is open on a Mac for every command, and why. */
export const SYSTEM_PLACES: readonly { path: string; why: string }[] = [
  { path: "/bin", why: "the system's programs" },
  { path: "/sbin", why: "the system's programs" },
  { path: "/usr", why: "the system's programs, libraries and data" },
  { path: "/System", why: "the system's libraries, which every program loads" },
  { path: "/opt", why: "programs of Homebrew and other package managers" },
  { path: "/nix/store", why: "programs of Nix" },
  { path: "/Library/Apple", why: "the system's updates of its libraries" },
  { path: "/Library/Developer", why: "Apple's compilers and headers" },
  { path: "/Library/Frameworks", why: "Python and other languages installed for all users" },
  { path: "/Library/Java", why: "Java, as its installers put it" },
  { path: "/Library/Fonts", why: "fonts, for tests that draw" },
  { path: "/Applications/Xcode.app", why: "Apple's compilers, when Xcode is installed; every cc and git of the system goes there" },
  { path: "/Library/Preferences/com.apple.dt.Xcode.plist", why: "that Xcode's license was accepted; without it Xcode's tools refuse to start. Nothing else is in it" },
  { path: "/private/etc", why: "the names of this machine, certificates and the shells' settings; what is secret in it only root reads" },
  { path: "/private/var/select", why: "which shell /bin/sh is" },
  { path: "/private/var/db/timezone", why: "the time zones" },
  { path: "/private/var/db/xcode_select_link", why: "which compiler is in use" },
  { path: "/private/var/run/resolv.conf", why: "read by every lookup of a name" },
  { path: "/opt/homebrew/etc/openssl@3", why: "without its settings Homebrew's Python, Ruby and curl do not start a secure connection" },
  { path: "/opt/homebrew/etc/ca-certificates", why: "certificates of the same" },
  { path: "/usr/local/etc/openssl@3", why: "the same on an Intel Mac" },
  { path: "/usr/local/etc/ca-certificates", why: "the same on an Intel Mac" },
];

function kindOf(path: string): HiddenPlace["is"] {
  try {
    return statSync(path).isDirectory() ? "folder" : "file";
  } catch {
    // Not there, a link to nothing, or behind a folder the owner's account
    // cannot enter, which a command of the same account cannot either.
    return "missing";
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Every secret place of this home folder, where it really is; one that is a
 * link is named at both ends. */
export function secretPlaces(home: string, others: readonly string[] = []): string[] {
  const root = canonicalPath(home);
  const paths = [...HIDDEN_IN_HOME.map((name) => join(root, name)), ...SECRET_PLACES, ...others];
  return [...new Set(paths.flatMap((path) => { const real = canonicalPath(path); return real !== path && isLink(path) ? [real, path] : [real]; }))];
}

/** What is closed and what is secret, with `others` (Hattera's data folder)
 * among the secret and `temp` (the owner's temp folder) among the closed. */
export function hiddenPlaces(home: string, others: readonly string[], temp: string, platform: NodeJS.Platform = process.platform): HiddenPlace[] {
  const secret = secretPlaces(home, others).map((path): HiddenPlace => ({ path, is: isLink(path) ? "missing" : kindOf(path) }));
  const closed = [canonicalPath(home), canonicalPath(temp), ...(CLOSED[platform] ?? [])].map((path): HiddenPlace => ({ path, is: kindOf(path), names: true }));
  // At the same path the later one decides: secret.
  return [...closed, ...secret];
}
