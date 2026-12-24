// Reducers for command output (P2-22, invariant 13): what a model reads of a
// project command's run is its failures, by name with their first lines,
// and the last lines; the full output goes to evidence. One reducer per
// known shape (vitest, tsc, eslint-style linters) and a generic one.
import type { ProjectCommandKind } from "../../shared/projects.ts";

export interface Failure {
  name: string;
  lines: string[];
}

export interface Reduced {
  shape: "vitest" | "tsc" | "lint" | "generic";
  failures: Failure[];
  /** The last lines of the output. */
  tail: string[];
}

export const MAX_FAILURES = 10;
export const FAILURE_LINES = 5;
export const TAIL_LINES = 40;
export const LINE_CHARS = 200;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const clip = (line: string) => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1)}…` : line);

export function plainLines(output: string): string[] {
  return output.replace(ANSI, "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());
}

function vitest(lines: string[]): Failure[] {
  const failures: Failure[] = [];
  const seen = new Set<string>();
  for (let at = 0; at < lines.length; at += 1) {
    const match = /^\s*FAIL\s+(.+ > .+?)\s*$/.exec(lines[at]!);
    if (!match) continue;
    const name = match[1]!.replace(/\s+\[[^\]]*\]$/, "");
    if (seen.has(name)) continue;
    seen.add(name);
    const detail: string[] = [];
    for (let next = at + 1; next < lines.length && detail.length < FAILURE_LINES; next += 1) {
      const line = lines[next]!;
      if (/^\s*FAIL\s/.test(line) || /^\s*⎯{3,}/.test(line)) break;
      if (!line.trim()) {
        if (detail.length) break;
        continue;
      }
      detail.push(clip(line.trim()));
    }
    failures.push({ name, lines: detail });
  }
  return failures;
}

function tsc(lines: string[]): Failure[] {
  const failures: Failure[] = [];
  for (const line of lines) {
    const match = /^(.+?)(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*[:-]\s*error (TS\d+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const [, file, l1, c1, l2, c2, code, message] = match;
    failures.push({ name: `${file}:${l1 ?? l2}:${c1 ?? c2} ${code}`, lines: [clip(message!)] });
  }
  return failures;
}

function lint(lines: string[]): Failure[] {
  const failures: Failure[] = [];
  let file = "";
  for (const line of lines) {
    if (/^\S.*\.[cm]?[jt]sx?$/.test(line.trim()) && !/\s{2,}/.test(line)) {
      file = line.trim();
      continue;
    }
    const match = /^\s+(\d+):(\d+)\s+error\s+(.+?)(?:\s{2,}(\S+))?$/.exec(line);
    if (match) failures.push({ name: `${file}:${match[1]}:${match[2]}${match[4] ? ` ${match[4]}` : ""}`, lines: [clip(match[3]!.trim())] });
  }
  return failures;
}

function generic(lines: string[]): Failure[] {
  return lines.filter((line) => /\b(error|failed|failure|fatal)\b/i.test(line)).map((line) => ({ name: clip(line.trim()), lines: [] }));
}

/** The failures and last lines of one command's output. A command that
 * exited 0 lists no failures. */
export function reduceOutput(kind: ProjectCommandKind, output: string, exitCode: number | null): Reduced {
  const lines = plainLines(output);
  while (lines.length && !lines.at(-1)) lines.pop();
  const tail = lines.slice(-TAIL_LINES).map(clip);
  let shape: Reduced["shape"] = "generic";
  if (kind === "test" && lines.some((line) => /\bvitest\b|^\s*FAIL\s+.+ > /i.test(line))) shape = "vitest";
  else if (lines.some((line) => /error TS\d+:/.test(line))) shape = "tsc";
  else if (kind === "lint" && lines.some((line) => /^\s+\d+:\d+\s+error\s/.test(line))) shape = "lint";
  if (exitCode === 0) return { shape, failures: [], tail };
  const found = shape === "vitest" ? vitest(lines) : shape === "tsc" ? tsc(lines) : shape === "lint" ? lint(lines) : generic(lines);
  return { shape, failures: found.slice(0, MAX_FAILURES), tail };
}

/** One command run in several parts, as one: every part's failures, and the
 * last lines of the first part that failed, or of the last part. `parts` is
 * never empty. */
export function joinReduced(parts: readonly (Reduced & { failed: boolean })[]): Reduced {
  const shown = parts.find((part) => part.failed) ?? parts.at(-1)!;
  return { shape: shown.shape, failures: parts.flatMap((part) => part.failures).slice(0, MAX_FAILURES), tail: shown.tail };
}
