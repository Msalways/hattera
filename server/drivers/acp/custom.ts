// Bring-your-own engine: any agent CLI that speaks ACP over stdio plugs in
// as an instance of this driver. Settings, Engines, "Add provider" writes one
// config entry per agent:
//
//   { "instances": { "custom-…": {
//       "driver": "customAcp", "customProvider": "acp",
//       "displayName": "My Agent",
//       "config": { "cli": "my-agent", "args": ["acp"],
//                   "version": { "command": "my-agent", "args": ["--version"] } } } } }
//
// `cli` is the executable and `args` its arguments, kept apart so neither is
// split or re-quoted. An older hand-written entry may carry the whole command
// in `cli` ("npx -y some-agent acp"); wrapper strings resolve through
// splitCliString as before. There is no auth story on purpose: the user's CLI
// is expected to be signed in from a terminal already, exactly like the qwen
// harness. Model choice stays inside the agent: we advertise a single
// passthrough id and never pass a model on argv, because -m conventions
// differ per CLI.
import { execCli, killCliTree, probeTimedOut, spawnCli } from "../../procs.ts";
import { locateCli } from "../../env-path.ts";
import { acpChildEnv, createAcpDriver, versionFromProbe, type AcpConfig, type AcpSupport } from "./core.ts";
import type { ProviderSnapshot } from "../../contracts.ts";

const CONFIGURE_HINT =
  'a custom ACP engine needs its command, such as `<your-agent> acp`: add it in Settings → Engines → Add provider → Own CLI agent, or use Set CLI…';

/** An owner's agent: its command, arguments, version command and folder. */
export interface CustomAcpConfig extends AcpConfig {
  /** The agent's arguments, passed as they are. Absent for an older entry
   * whose `cli` carries the whole command line. */
  args?: string[];
  /** How to ask its version, run on its own. Absent: no version is asked,
   * and the engine is ready once its command is found. */
  version?: { command: string; args: string[] };
}

const stringList = (value: unknown, limit: number): string[] | undefined =>
  Array.isArray(value) && value.length <= limit && value.every((part) => typeof part === "string") ? value as string[] : undefined;

/** The snapshot of an owner's agent: its version command when it has one,
 * else whether its command is there at all. The agent's own command line is
 * never run with --version added: that starts the agent. */
async function customSnapshot(env: Record<string, string | undefined>, config: CustomAcpConfig): Promise<ProviderSnapshot> {
  if (!config.version) {
    return locateCli(config.cli)
      ? { state: "available", version: null, authenticated: true }
      : { state: "unavailable", reason: `\`${config.cli}\` isn't installed, or isn't on this app's PATH. Check the command in this agent's settings, then check again.` };
  }
  const { command, args } = config.version;
  return await new Promise<ProviderSnapshot>((resolve) => {
    execCli(command, args, { timeout: 8_000, env }, (error, stdout, stderr) => {
      if (probeTimedOut(error)) {
        resolve({ state: "unavailable", unconfirmed: "no-answer", reason: `\`${command}\` did not answer in time. Run it on the server to see why, then check again.` });
        return;
      }
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Never echo the command's output or environment into Settings.
        resolve({ state: "unavailable", reason: code === "ENOENT"
          ? `\`${command}\` isn't installed, or isn't on this app's PATH. Check the version command in this agent's settings.`
          : `\`${command}\` version check failed. Run it on the server to see why, then check again.` });
        return;
      }
      const version = versionFromProbe(stdout, stderr);
      resolve(version
        ? { state: "available", version, authenticated: true }
        : { state: "unavailable", reason: `\`${command}\` returned no version. Check the version command in this agent's settings.` });
    });
  });
}

const support: AcpSupport = {
  driverKind: "customAcp",
  displayName: "Custom (ACP)",
  access: "custom",
  // One passthrough id: the agent runs whatever it is configured for.
  // Advertising a made-up catalog would promise switching we cannot do.
  models: { default: "agent-default", options: [{ id: "agent-default", label: "Agent default", ownChoice: true }] },
  defaultCli: "",
  nativeSource: "custom.acp",
  loginNote: CONFIGURE_HINT,
  // The agent's own arguments ride resolveCommand; nothing per turn.
  spawnArgs: () => [],
  resolveCommand: async (_env, config) => {
    const args = (config as CustomAcpConfig).args;
    return args ? { command: config.cli, args } : { command: config.cli };
  },
  // A folder the owner chose for every turn wins over the conversation's.
  fixedCwd: (config) => config.workspace,
  snapshot: (env, config) => customSnapshot(env, config as CustomAcpConfig),
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

const base = createAcpDriver(support);

export const CustomAcpDriver: typeof base = {
  ...base,
  // decodeAcpConfig never throws (a missing cli falls back to defaultCli,
  // which is empty here). Turn every blank-command path into the same
  // teaching shadow row instead of a bare spawn ENOENT at first send.
  decodeConfig(raw) {
    const decoded: CustomAcpConfig = base.decodeConfig(raw);
    if (!decoded.cli.trim()) throw new Error(CONFIGURE_HINT);
    const record = (raw ?? {}) as Record<string, unknown>;
    const args = stringList(record.args, 64);
    if (record.args !== undefined && !args) throw new Error("A custom ACP engine's args are a list of strings.");
    const version = record.version as { command?: unknown; args?: unknown } | undefined;
    const versionArgs = stringList(version?.args, 16);
    if (version !== undefined && (typeof version?.command !== "string" || !version.command.trim() || !versionArgs)) {
      throw new Error("A custom ACP engine's version command is { command, args }.");
    }
    return {
      ...decoded,
      ...(args ? { args } : {}),
      ...(version ? { version: { command: (version.command as string).trim(), args: versionArgs! } } : {}),
    };
  },
  async create(input) {
    if (!input.config.cli.trim()) throw new Error(CONFIGURE_HINT);
    return base.create(input);
  },
};

/** What an ACP initialize handshake with an agent showed. */
export type AcpLaunchCheck =
  | { ok: true; agent: { name: string | null; version: string | null }; protocolVersion: number | null; authMethods: string[] }
  | { ok: false; error: string };

const LAUNCH_CHECK_TIMEOUT_MS = 15_000;
const MAX_CHECK_STDOUT = 1_000_000;

/** "Test launch": start the agent as a turn would, send ACP `initialize`,
 * report what it answered, and stop it. Nothing else is asked of the agent,
 * and nothing it prints is echoed back beyond the fields of that answer. */
export function checkAcpLaunch(input: { command: string; args: string[]; environment: Record<string, string>; cwd: string; timeoutMs?: number }): Promise<AcpLaunchCheck> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(input.command, input.args, { cwd: input.cwd, env: acpChildEnv(input.environment), stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ok: false, error: `The agent did not start: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    let settled = false;
    let buffer = "";
    let received = 0;
    const finish = (result: AcpLaunchCheck) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void killCliTree(child).catch(() => undefined);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "The agent started but did not answer ACP initialize within 15 seconds. Check that its arguments start its ACP mode." }),
      input.timeoutMs ?? LAUNCH_CHECK_TIMEOUT_MS);
    timer.unref?.();
    child.on("error", (error: NodeJS.ErrnoException) => finish({ ok: false, error: error.code === "ENOENT"
      ? `\`${input.command}\` isn't installed, or isn't on this app's PATH.`
      : error.code === "EACCES" ? `\`${input.command}\` isn't executable.` : `The agent did not start: ${error.message}` }));
    child.on("close", (code) => finish({ ok: false, error: `The agent exited (${code ?? "on a signal"}) before answering ACP initialize. Check its arguments and that it is signed in.` }));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      received += chunk.length;
      if (received > MAX_CHECK_STDOUT) return finish({ ok: false, error: "The agent printed too much before answering ACP initialize." });
      buffer += chunk;
      let newline: number;
      while (!settled && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        let message: any;
        try { message = JSON.parse(line); } catch { continue; } // banners and logs are not the answer
        if (message?.id !== 1 || message.method !== undefined) continue;
        if (message.error) {
          finish({ ok: false, error: `The agent refused ACP initialize: ${typeof message.error.message === "string" ? message.error.message.slice(0, 200) : "no reason given"}` });
          return;
        }
        const result = message.result ?? {};
        const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : null);
        finish({
          ok: true,
          agent: { name: text(result.agentInfo?.title) ?? text(result.agentInfo?.name), version: text(result.agentInfo?.version) },
          protocolVersion: typeof result.protocolVersion === "number" ? result.protocolVersion : null,
          authMethods: Array.isArray(result.authMethods) ? result.authMethods.flatMap((method: { id?: unknown }) => typeof method?.id === "string" ? [method.id.slice(0, 100)] : []) : [],
        });
      }
    });
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: 1,
        clientInfo: { name: "hattera_launch_check", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      } })}\n`);
    } catch {
      // the close handler reports a dead child
    }
  });
}
