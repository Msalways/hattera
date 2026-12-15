// The person's OpenCode configuration, read as OpenCode itself reads it.
// Read only: nothing here writes OpenCode's files.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";

/** OpenCode's global config folder for a process run with `env`. */
export function opencodeConfigDir(env: Record<string, string | undefined>): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
}

/** JSON with comments and trailing commas, as OpenCode reads its config. */
export function parseJsonc(text: string): unknown {
  let plain = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (inString) {
      plain += character;
      if (character === "\\") plain += text[++index] ?? "";
      else if (character === '"') inString = false;
    } else if (character === '"') {
      inString = true;
      plain += character;
    } else if (character === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      plain += "\n";
    } else if (character === "/" && text[index + 1] === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
    } else plain += character;
  }
  try {
    return JSON.parse(plain.replace(/,(\s*[}\]])/gu, "$1"));
  } catch {
    return undefined;
  }
}

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Every config an OpenCode process run with `env` in `cwd` reads, parsed,
 * in OpenCode's own order, each later one merged over the ones before: the
 * global config, OPENCODE_CONFIG, project files from the root down (unless
 * project config is off), the .opencode folders, then
 * OPENCODE_CONFIG_CONTENT. A file that is missing or not JSON(C) is left
 * out. */
export function openCodeConfigs(
  env: Record<string, string | undefined>,
  cwd: string,
  projectConfig: boolean,
): unknown[] {
  const texts: Array<string | undefined> = [];
  const global = opencodeConfigDir(env);
  for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) texts.push(readText(join(global, name)));
  if (env.OPENCODE_CONFIG) texts.push(readText(env.OPENCODE_CONFIG));
  const projectFolders: string[] = [];
  if (projectConfig) {
    // Up to the git root, or the top of the disk outside git.
    for (let folder = resolvePath(cwd); ; folder = dirname(folder)) {
      projectFolders.push(folder);
      if (existsSync(join(folder, ".git")) || dirname(folder) === folder) break;
    }
    for (const folder of [...projectFolders].reverse()) {
      for (const name of ["opencode.json", "opencode.jsonc"]) texts.push(readText(join(folder, name)));
    }
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const configFolders = [
    ...projectFolders.map((folder) => join(folder, ".opencode")),
    join(home, ".opencode"),
    ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : []),
  ];
  for (const folder of configFolders) {
    for (const name of ["opencode.json", "opencode.jsonc"]) texts.push(readText(join(folder, name)));
  }
  texts.push(env.OPENCODE_CONFIG_CONTENT);
  return texts.flatMap((text) => {
    const config = text ? parseJsonc(text) : undefined;
    return config !== undefined ? [config] : [];
  });
}
