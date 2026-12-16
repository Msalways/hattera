import { describe, expect, it } from "vitest";
import type { WireMessage } from "../shared/wire.ts";
import { ATTACHMENT_TOKENS, contextBreakdown } from "./context-breakdown.ts";

const msg = (id: string, extra: Partial<WireMessage>): WireMessage => ({ id, role: "bot", kind: "text", at: 1, ...extra }) as WireMessage;
const text = (bytes: number) => "x".repeat(bytes);
const byPart = (result: ReturnType<typeof contextBreakdown>) => Object.fromEntries(result.parts.map(({ part, tokens }) => [part, tokens]));

describe("contextBreakdown", () => {
  it("splits the prompt into instructions and memory, and the transcript into messages, tool steps and files", () => {
    const result = contextBreakdown({
      sections: [{ id: "persona", bytes: 400 }, { id: "soul", bytes: 400 }, { id: "memory", bytes: 200 }, { id: "team-memory", bytes: 120 }, { id: "recent", bytes: 80 }],
      messages: [
        msg("u1", { role: "user", text: text(40), attachments: [{ kind: "image", path: "a.png", mime: "image/png" }] }),
        msg("t1", { kind: "activity", tool: { name: text(8), input: text(12), output: text(20) } }),
        msg("b1", { text: text(80) }),
      ],
      measured: undefined,
    });
    expect(byPart(result)).toEqual({ instructions: 200, memory: 100, files: ATTACHMENT_TOKENS, transcript: 30, tools: 10 });
    expect(result.estimatedTokens).toBe(200 + 100 + ATTACHMENT_TOKENS + 30 + 10);
    expect(result).toMatchObject({ measured: null, differsByPercent: null, promptKnown: true });
  });

  it("counts only what a compaction kept, plus its summary", () => {
    const result = contextBreakdown({
      sections: undefined,
      messages: [
        msg("u1", { role: "user", text: text(4_000) }),
        msg("b1", { text: text(4_000) }),
        msg("u2", { role: "user", text: text(40) }),
        msg("c1", { kind: "compaction", compaction: { summary: text(400), firstKeptId: "u2", foldedThroughId: "b1", tokensBefore: 2_100, by: "harness" } }),
        msg("b2", { text: text(40) }),
      ],
      measured: undefined,
    });
    expect(byPart(result).transcript).toBe(120);
    expect(result.promptKnown).toBe(false);
    expect(byPart(result).instructions).toBe(0);
  });

  it("names how far the estimate is from the engine's reading, so the UI can state the margin", () => {
    const result = contextBreakdown({ sections: [{ id: "soul", bytes: 4_000 }], messages: [msg("b1", { text: text(4_000) })], measured: { tokens: 2_200, window: 200_000 } });
    expect(result.estimatedTokens).toBe(2_000);
    expect(result.measured).toEqual({ tokens: 2_200, window: 200_000 });
    expect(result.differsByPercent).toBe(9);
  });

  it("reads the carried summary of a fresh thread as transcript", () => {
    const result = contextBreakdown({ sections: [], messages: [msg("c", { text: text(400), carriedFrom: { botId: "b", threadId: "t0", title: "Old" } })], measured: undefined });
    expect(byPart(result).transcript).toBe(100);
  });
});
