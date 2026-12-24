// What a confined command may not read (confine.ts): the one list. A place is
// on it when what is there lets its reader act as the owner, or is the
// owner's private correspondence or browsing, and no build or test has a
// reason to read it. A tool's settings that hold a password beside what a
// build needs (Maven's settings.xml, Gradle's gradle.properties) are not on
// it: a build without them fails, and with no network a command cannot send
// them anywhere.
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";

import type { HiddenPlace } from "./confine.ts";
import { canonicalPath } from "./real-path.ts";

/** Relative to the owner's home folder. */
export const HIDDEN_IN_HOME: readonly string[] = [
  // Keys and signed-in sessions of the system and of cloud accounts.
  ".ssh", ".gnupg", "Library/Keychains", ".local/share/keyrings", ".password-store", ".config/op", ".vault-token",
  ".aws", ".azure", ".config/gcloud", ".kube", ".docker", ".terraform.d",
  // Accounts of code hosts and package registries.
  ".config/gh", ".config/hub", ".config/glab-cli", ".git-credentials", ".config/git/credentials", ".netrc", ".npmrc", ".yarnrc.yml", ".pypirc",
  ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".pgpass", ".my.cnf",
  // Hattera's settings and keys, and the engines' accounts and chats.
  ".hattera", ".openmausbot", ".opengrokbot", ".claude", ".claude.json", ".codex", ".gemini", ".cline", ".kimi-code", ".pi", ".cursor", ".copilot",
  ".config/opencode", ".local/share/opencode", "Library/Application Support/Claude", "Library/Application Support/Hattera", "Library/Logs/Hattera",
  // What the owner typed, wrote and browsed.
  ".zsh_history", ".zsh_sessions", ".bash_history", ".psql_history", ".node_repl_history", ".python_history",
  "Library/Mail", "Library/Messages", "Library/Cookies", "Library/Safari", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  "Library/Application Support/Arc", "Library/Application Support/BraveSoftware", "Library/Application Support/Microsoft Edge",
  ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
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

/** The home folder's places and `others` (Hattera's data folder, the
 * owner's temp folder with its engines' settings files), each where it
 * really is; one that is a link is hidden at both ends. */
export function hiddenPlaces(home: string, others: readonly string[]): HiddenPlace[] {
  const root = canonicalPath(home);
  const found = new Map<string, HiddenPlace>();
  for (const path of [...HIDDEN_IN_HOME.map((name) => join(root, name)), ...others]) {
    const real = canonicalPath(path);
    found.set(real, { path: real, is: kindOf(real) });
    // The link itself is only a name, so there is nothing to cover on Linux.
    if (real !== path && isLink(path)) found.set(path, { path, is: "missing" });
  }
  return [...found.values()];
}
