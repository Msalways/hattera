// The token reader on logs written here: no model, no server.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { claudeFolderName, claudeRequests, codexRequests, perModel, sumOf } from "./tokens.ts";

const temp = () => mkdtempSync(join(tmpdir(), "token-reader-"));
const jsonl = (...rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

describe("claudeRequests", () => {
  const answer = (id: string, model: string, output: number) => ({ type: "assistant", timestamp: "2026-12-29T10:00:00Z", message: { id, model, usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: output } } });

  it("counts a streamed answer once, with its last usage, and leaves out Claude Code's own words", () => {
    const projects = temp();
    const folder = join(projects, claudeFolderName("/tmp/run-a/app"));
    mkdirSync(folder);
    writeFileSync(join(folder, "one.jsonl"), `${jsonl(answer("m1", "sonnet", 1), answer("m1", "sonnet", 50), answer("m2", "haiku", 7), answer("m3", "<synthetic>", 9))}{"type":"assist`);
    const rows = claudeRequests(projects, "/tmp/run-a");
    expect(sumOf(rows)).toEqual({ requests: 2, sessions: 1, processed: 204, reread: 2000, output: 57 });
    expect(Object.keys(perModel(rows)).sort()).toEqual(["claude:haiku", "claude:sonnet"]);
  });

  it("reads the run's own folders only", () => {
    const projects = temp();
    for (const path of ["/tmp/run-a", "/tmp/run-a/data/copy", "/tmp/run-ab", "/tmp/other"]) {
      mkdirSync(join(projects, claudeFolderName(path)));
      writeFileSync(join(projects, claudeFolderName(path), "s.jsonl"), jsonl(answer(path, "sonnet", 1)));
    }
    expect(claudeRequests(projects, "/tmp/run-a")).toHaveLength(2);
  });
});

describe("codexRequests", () => {
  const used = (input: number, cached: number, total: number) => ({ type: "event_msg", timestamp: "2026-12-29T10:00:00Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: 5 }, total_token_usage: { input_tokens: total } } } });

  it("takes the cached part out of the input, and counts a repeated report once", () => {
    const sessions = temp();
    writeFileSync(join(sessions, "rollout-1.jsonl"), jsonl({ type: "session_meta", payload: { cwd: "C:\\Temp\\Run-A\\app" } }, { type: "turn_context", payload: { model: "gpt" } }, used(100, 0, 100), used(100, 0, 100), used(300, 100, 400)));
    writeFileSync(join(sessions, "rollout-2.jsonl"), jsonl({ type: "session_meta", payload: { cwd: "C:\\Temp\\Run-AB" } }, used(100, 0, 100)));
    expect(perModel(codexRequests(sessions, "c:/temp/run-a", 0))).toEqual({ "codex:gpt": { requests: 2, sessions: 1, processed: 300, reread: 100, output: 10 } });
  });
});
