// K4: the Terminal tab's shell starts with an allowlisted environment, never
// with this server's secrets. Pure: no shell is started here.
import { describe, expect, it } from "vitest";
import { posixShell, terminalEnv, terminalShell, windowsShell } from "./env.ts";

const account = { username: "owner", homedir: "/Users/owner", shell: "/bin/zsh" };

/** What a Hattera server's environment can hold. */
const serverEnv: NodeJS.ProcessEnv = {
  HOME: "/tmp/not-the-owner-home",
  USER: "someone-else",
  SHELL: "/bin/bash",
  PATH: "/Applications/Hattera.app/Contents/Resources/bin:/usr/bin",
  LANG: "de_DE.UTF-8",
  LC_TIME: "en_GB.UTF-8",
  TZ: "Europe/Berlin",
  TMPDIR: "/var/folders/xy/T/",
  ANTHROPIC_API_KEY: "sk-ant-secret",
  OPENAI_API_KEY: "sk-secret",
  GITHUB_TOKEN: "ghp_secret",
  GH_TOKEN: "ghp_secret",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  OMB_LICENSE_KEY: "license",
  OMB_CLOUD_TOKEN: "cloud",
  OMB_DATA_DIR: "/Users/owner/.hattera",
  HATTERA_DESKTOP_CAPABILITY: "cap",
  OMB_DESKTOP_PARENT: "1",
  ELECTRON_RUN_AS_NODE: "1",
  NODE_OPTIONS: "--require /tmp/evil.js",
  HTTPS_PROXY: "http://user:pass@proxy",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
};

describe("the terminal's environment on macOS and Linux", () => {
  const env = terminalEnv(serverEnv, "darwin", account);

  it("holds only the allowlisted names", () => {
    expect(Object.keys(env).sort()).toEqual(["COLORTERM", "HOME", "LANG", "LC_TIME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "TZ", "USER"]);
  });

  it("takes the owner's identity from the account, not from this process", () => {
    expect(env).toMatchObject({ HOME: "/Users/owner", USER: "owner", LOGNAME: "owner", SHELL: "/bin/zsh" });
  });

  it("starts PATH from the system default; the login profile builds the owner's own", () => {
    expect(env.PATH).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  });

  it("carries no token, key, proxy, agent socket or runtime option", () => {
    const values = Object.values(env).join("\n");
    for (const secret of ["sk-ant-secret", "sk-secret", "ghp_secret", "aws-secret", "license", "cloud", "cap", "evil", "user:pass", "agent.sock", ".hattera"]) {
      expect(values).not.toContain(secret);
    }
  });

  it("keeps the locale and sets UTF-8 when there is none", () => {
    expect(env.LANG).toBe("de_DE.UTF-8");
    expect(terminalEnv({}, "linux", account).LANG).toBe("en_US.UTF-8");
    expect(terminalEnv({ LC_ALL: "C.UTF-8" }, "linux", account)).toMatchObject({ LC_ALL: "C.UTF-8" });
    expect(terminalEnv({ LC_ALL: "C.UTF-8" }, "linux", account).LANG).toBeUndefined();
  });

  it("is a terminal with colour", () => {
    expect(env).toMatchObject({ TERM: "xterm-256color", COLORTERM: "truecolor" });
  });
});

describe("the terminal's environment on Windows", () => {
  const source: NodeJS.ProcessEnv = {
    SYSTEMROOT: "C:\\Windows",
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATH: "C:\\Windows\\system32;C:\\Program Files\\PowerShell\\7",
    USERPROFILE: "C:\\Users\\owner",
    APPDATA: "C:\\Users\\owner\\AppData\\Roaming",
    OPENAI_API_KEY: "sk-secret",
    OMB_LICENSE_KEY: "license",
    NODE_OPTIONS: "--inspect",
  };
  const env = terminalEnv(source, "win32", account);

  it("keeps what Windows needs, matching names case-insensitively, and nothing else", () => {
    expect(env).toEqual({
      SystemRoot: "C:\\Windows",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      Path: "C:\\Windows\\system32;C:\\Program Files\\PowerShell\\7",
      USERPROFILE: "C:\\Users\\owner",
      APPDATA: "C:\\Users\\owner\\AppData\\Roaming",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
  });

  it("uses PowerShell 7 when it is on Path, else Windows PowerShell", () => {
    expect(windowsShell(env, (path) => path === "C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    expect(windowsShell(env, () => false)).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });
});

describe("the shell", () => {
  it("is the account's login shell, started as a login shell", () => {
    expect(terminalShell(serverEnv, "linux", account)).toMatchObject({ file: "/bin/zsh", args: ["-l"] });
  });

  it("falls back to /bin/sh, never to this process's $SHELL", () => {
    expect(posixShell({ ...account, shell: null })).toBe("/bin/sh");
    expect(posixShell({ ...account, shell: "zsh" })).toBe("/bin/sh");
    expect(terminalShell(serverEnv, "linux", { ...account, shell: "" }).file).toBe("/bin/sh");
  });

  it("is PowerShell without its banner on Windows", () => {
    expect(terminalShell({ SystemRoot: "C:\\Windows" }, "win32", account)).toMatchObject({ args: ["-NoLogo"] });
  });
});
