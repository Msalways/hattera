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

/** Closed beside the home folder. On Linux what is not shown is not there at
 * all (confine.ts), so there it is the home folder's own place only. */
const CLOSED: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  darwin: ["/Users", "/Volumes", "/Network", "/cores", "/private/tmp", "/private/var/tmp", "/private/var/folders", "/private/var/log", "/private/var/spool", "/private/var/mail", "/private/var/root",
    // The databases and logs of what Homebrew runs.
    "/opt/homebrew/var", "/usr/local/var"],
  linux: ["/home", "/root"],
};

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
