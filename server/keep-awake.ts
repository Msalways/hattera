// Keep the machine awake while runs are active (P2-14, Q4, spike SP-7).
//
// An owner setting, off by default (`features.keepAwakeWhileRunning`): while
// any run is running or queued, the machine is kept from idle sleep, and
// released the moment none is.
//
// Who holds it:
// - Under the desktop shell, the shell: it already holds a power assertion
//   for routines by polling /api/routines/wake, and holds one for runs when
//   that answer says `runs: true` (electron/routine-wake.mjs). Nothing is
//   started here.
// - Headless (the pnpm server), one built-in helper per platform, never an
//   extra install: macOS `caffeinate -i -w <server pid>`, Linux
//   `systemd-inhibit` around a `sleep` tied to the server, Windows
//   PowerShell's SetThreadExecutionState until the server exits. Each dies
//   with the server, so a crash never leaves the machine held. Without one,
//   the setting says it is not available here.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";

import { childEnv, DESKTOP_SESSION, DIRECT } from "./child-env.ts";

export interface KeepAwakeHold {
  release(): void;
}

/** One way to hold the machine awake. */
export interface KeepAwakeHelper {
  /** What holds it, for the owner ("caffeinate", "desktop app", ...). */
  readonly name: string;
  hold(): KeepAwakeHold;
}

type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface HelperEnvironment {
  platform: NodeJS.Platform;
  /** The server runs under the desktop shell, which holds the assertion. */
  desktop: boolean;
  pid: number;
  spawn?: Spawn;
  exists?: (file: string) => boolean;
  report?: (message: string) => void;
}

/** A helper process that holds until it is killed or the server exits. */
function processHelper(name: string, command: string, args: readonly string[], env: HelperEnvironment): KeepAwakeHelper {
  const spawn = env.spawn ?? (nodeSpawn as Spawn);
  const report = env.report ?? ((message: string) => console.error(`[keep-awake] ${message}`));
  return {
    name,
    hold() {
      const child = spawn(command, args, { stdio: "ignore", windowsHide: true, env: childEnv({ pass: [...DIRECT, ...DESKTOP_SESSION] }) });
      child.on("error", (error) => report(`${name} could not hold this machine awake: ${error.message}`));
      let released = false;
      child.on("exit", (code) => { if (code && !released) report(`${name} stopped holding this machine awake (code ${code})`); });
      child.unref?.();
      return {
        release() {
          released = true;
          if (child.exitCode === null && child.signalCode === null) child.kill();
        },
      };
    },
  };
}

/** The shell holds its own assertion from /api/routines/wake; holding here
 * is only the state that answer reads. */
export function shellHelper(): KeepAwakeHelper & { held(): boolean } {
  let holds = 0;
  return {
    name: "desktop app",
    hold() {
      holds += 1;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          holds -= 1;
        },
      };
    },
    held: () => holds > 0,
  };
}

/** The helper for this machine, or null when none is available. */
export function keepAwakeHelperFor(env: HelperEnvironment): KeepAwakeHelper | null {
  const exists = env.exists ?? existsSync;
  if (env.platform === "darwin") {
    return exists("/usr/bin/caffeinate") ? processHelper("caffeinate", "/usr/bin/caffeinate", ["-i", "-w", String(env.pid)], env) : null;
  }
  if (env.platform === "linux") {
    const inhibit = ["/usr/bin/systemd-inhibit", "/bin/systemd-inhibit"].find((file) => exists(file));
    // The inhibitor lives as long as its command: a shell that waits for
    // the server to exit.
    return inhibit ? processHelper("systemd-inhibit", inhibit, ["--what=idle:sleep", "--who=Hattera", "--why=Runs are active", "--mode=block",
      "/bin/sh", "-c", `while kill -0 ${env.pid} 2>/dev/null; do sleep 30; done`], env) : null;
  }
  if (env.platform === "win32") {
    const script = keepWindowsAwake(env.pid);
    return processHelper("PowerShell", "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], env);
  }
  return null;
}

/** Keeps Windows awake until this process has ended. */
export function keepWindowsAwake(pid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$signature = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    "$power = Add-Type -MemberDefinition $signature -Name Power -Namespace Hattera -PassThru",
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by this thread until it ends.
    // Not as 0x80000001: PowerShell reads that as a negative number and
    // refuses it here. The answer is the state before, and 0 for a failure.
    "if (-not $power::SetThreadExecutionState(2147483649)) { throw 'Windows refused' }",
    `Wait-Process -Id ${pid}`,
  ].join("; ");
}

export interface KeepAwake {
  /** Hold or release to match the setting and whether runs are active. */
  sync(): void;
  /** Whether a hold is on now. */
  holding(): boolean;
  /** Who holds it, or null when no helper is available here. */
  helperName(): string | null;
  /** Releases any hold. */
  stop(): void;
}

export function createKeepAwake(deps: {
  /** The owner's setting. */
  enabled(): boolean;
  /** Whether any run is running or queued. */
  active(): boolean;
  helper: KeepAwakeHelper | null;
  report?: (message: string) => void;
}): KeepAwake {
  const report = deps.report ?? ((message: string) => console.log(`[keep-awake] ${message}`));
  let hold: KeepAwakeHold | null = null;
  const release = (why: string) => {
    if (!hold) return;
    hold.release();
    hold = null;
    report(`released: ${why}`);
  };
  return {
    sync() {
      const want = deps.enabled() && deps.helper !== null && deps.active();
      if (want && !hold) {
        hold = deps.helper!.hold();
        report(`holding this machine awake while runs are active (${deps.helper!.name})`);
      } else if (!want) {
        release(deps.enabled() ? "no run is active" : "the setting is off");
      }
    },
    holding: () => hold !== null,
    helperName: () => deps.helper?.name ?? null,
    stop: () => release("stopped"),
  };
}
