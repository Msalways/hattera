// The Terminal tab's shell: which program, and the environment it starts with.
//
// The shell is the owner's login shell, started as a login shell so it reads
// the owner's own profile (PATH, aliases, prompt) exactly as a terminal app
// would. Its environment is built from an ALLOWLIST, never by copying this
// server's environment and deleting known secrets: the server holds model
// keys, workspace and control-plane credentials, the desktop app's owner
// capability, Electron's private variables and whatever a future change adds.
// A denylist would miss the next one; an allowlist cannot.
//
// What the shell gets, and only this:
//
//   POSIX (macOS, Linux)
//     HOME, USER, LOGNAME, SHELL   from the account database (os.userInfo),
//                                  not from this process's env
//     PATH                         a fixed system default; the login shell's
//                                  profile builds the owner's own PATH on it
//     LANG, LC_ALL, LC_CTYPE, ...  the locale, when this process has one,
//                                  else LANG=en_US.UTF-8 so UTF-8 works
//     TZ, TMPDIR                   when set
//     TERM=xterm-256color, COLORTERM=truecolor
//
//   Windows
//     the variables Windows itself needs to start programs and find the
//     owner's folders (SystemRoot, ComSpec, Path, PATHEXT, USERPROFILE,
//     APPDATA, LOCALAPPDATA, TEMP, ...), copied when set; names compare
//     case-insensitively, as Windows does. There is no login profile to
//     rebuild Path, so the system's Path is passed on as it is.
//
// Nothing else crosses: no OMB_* or HATTERA_* variable, no provider key, no
// token, no proxy setting, no NODE_OPTIONS or ELECTRON_* variable.
import { userInfo } from "node:os";
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

const POSIX_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** Locale variables the shell keeps, when this process has them. */
const LOCALE_NAMES = ["LANG", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME"] as const;

/** Windows variables a shell needs to start programs and find the owner's folders. */
export const WINDOWS_ALLOWED_ENV = [
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "Path", "PATHEXT",
  "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
  "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432",
  "TEMP", "TMP", "PUBLIC", "ALLUSERSPROFILE",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "OS",
  "PSModulePath",
] as const;

export interface OwnerAccount {
  username: string;
  homedir: string;
  /** The login shell from the account database; null when it has none (Windows). */
  shell: string | null;
}

export function ownerAccount(): OwnerAccount {
  const info = userInfo();
  return { username: info.username, homedir: info.homedir, shell: info.shell };
}

export interface TerminalShell {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/** The environment the Terminal tab's shell starts with (see the header). */
export function terminalEnv(source: NodeJS.ProcessEnv, platform: NodeJS.Platform, account: OwnerAccount): Record<string, string> {
  if (platform === "win32") {
    const env: Record<string, string> = {};
    const byUpper = new Map(Object.keys(source).map((key) => [key.toUpperCase(), key]));
    for (const name of WINDOWS_ALLOWED_ENV) {
      const key = byUpper.get(name.toUpperCase());
      const value = key === undefined ? undefined : source[key];
      if (typeof value === "string" && value !== "") env[name] = value;
    }
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    return env;
  }
  const shell = posixShell(account);
  const env: Record<string, string> = {
    HOME: account.homedir,
    USER: account.username,
    LOGNAME: account.username,
    SHELL: shell,
    PATH: POSIX_PATH,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };
  for (const name of LOCALE_NAMES) {
    const value = source[name];
    if (typeof value === "string" && value !== "") env[name] = value;
  }
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = "en_US.UTF-8";
  for (const name of ["TZ", "TMPDIR"] as const) {
    const value = source[name];
    if (typeof value === "string" && value !== "") env[name] = value;
  }
  return env;
}

/** The owner's login shell: the account's own, else /bin/sh. Never $SHELL
 * from this process, which is whatever launched the server. */
export function posixShell(account: OwnerAccount): string {
  const shell = account.shell?.trim();
  return shell && shell.startsWith("/") ? shell : "/bin/sh";
}

const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh"]);

/** Whether the shell reads a POSIX script; fish and tcsh do not. */
export function readsPosixScript(shell: string): boolean {
  return POSIX_SHELLS.has(posix.basename(shell));
}

/** PowerShell 7 when it is installed, else Windows PowerShell. */
export function windowsShell(env: Record<string, string>, exists: (path: string) => boolean = existsSync): string {
  for (const dir of (env.Path ?? "").split(";")) {
    if (!dir) continue;
    const candidate = win32.join(dir, "pwsh.exe");
    if (exists(candidate)) return candidate;
  }
  const root = env.SystemRoot ?? "C:\\Windows";
  return win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** The program, its arguments and its environment. */
export function terminalShell(source: NodeJS.ProcessEnv, platform: NodeJS.Platform, account: OwnerAccount = ownerAccount()): TerminalShell {
  const env = terminalEnv(source, platform, account);
  if (platform === "win32") return { file: windowsShell(env), args: ["-NoLogo"], env };
  // -l: a login shell, so the owner's profile sets PATH and the rest.
  return { file: posixShell(account), args: ["-l"], env };
}
