// Setup A: the owner's own Claude Code, no Hattera. It starts no server.
//
//   node evals/live/token-bench/claude-alone.ts <label> <trip|notebook>
//
// LIVE: it uses the owner's Claude plan, for two requests on Sonnet.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

import { removeTempDir } from "../../../server/testing/cleanup.ts";
import { isJob, requests, type Job } from "./app.ts";
import { commitAll, EFFORT, measure, MODEL, newFolder, type Row } from "./run.ts";

/** The environment of a person's own terminal: without what the session that
 * started this script, or a Hattera, put there. */
export function ownEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_EFFORT|CLAUDE_PID|AI_AGENT|OMB_|HATTERA_|OPENMAUSBOT_|NODE_OPTIONS)/i.test(name)) delete env[name];
  return env;
}

/** The program itself, by path: npm's `claude.cmd` cannot be started without
 * a shell on Windows. */
export function claudeProgram(): string {
  if (process.platform !== "win32") return "claude";
  const found = (process.env.PATH ?? "").split(delimiter)
    .flatMap((folder) => [join(folder, "claude.exe"), join(folder, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")])
    .find((path) => existsSync(path));
  if (!found) throw new Error("claude.exe is not on the PATH");
  return found;
}

function ask(folder: string, text: string, resume: string | null): Promise<string> {
  const args = ["-p", "--output-format", "json", "--model", MODEL, "--effort", EFFORT, "--permission-mode", "acceptEdits",
    "--allowedTools", "Read,Edit,Write,Grep,Glob,Bash,PowerShell", ...(resume ? ["--resume", resume] : [])];
  return new Promise((resolve, reject) => {
    const child = spawn(claudeProgram(), args, { cwd: folder, env: ownEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill(), 40 * 60_000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        const answer = JSON.parse(out) as { session_id: string; is_error?: boolean; result?: string };
        if (answer.is_error) throw new Error(String(answer.result).slice(0, 300));
        resolve(answer.session_id);
      } catch (error) {
        reject(new Error(`claude ended with code ${code}: ${String(error).slice(0, 300)} ${err.slice(0, 300)}`));
      }
    });
    child.stdin.end(text);
  });
}

export async function claudeAlone(label: string, job: Job, slots: { pause<T>(during: () => Promise<T>): Promise<T> }): Promise<Row> {
  const folders = newFolder("A", job);
  const texts = requests(job, null);
  let session: string | null = null;
  try {
    return await measure("A", job, label, folders, {
      async ask(request) {
        session = await ask(folders.app, texts[request], session);
      },
      delivered: async () => ({ folder: folders.app, what: "the project's own folder" }),
      accept: () => commitAll(folders.app, "Build the app"),
    }, slots);
  } finally {
    await removeTempDir(folders.root);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [label, job] = process.argv.slice(2);
  if (!label || !isJob(job)) {
    console.error("Usage: claude-alone.ts <label> <trip|notebook>");
    process.exit(2);
  }
  const row = await claudeAlone(label, job, { pause: (during) => during() });
  console.log(JSON.stringify(row, null, 1));
  process.exit(row.error ? 1 : 0);
}

