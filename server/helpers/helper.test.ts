import { describe, expect, it } from "vitest";

import { HELPER_CALLS, parseReply, runHelper, type HelperAsk } from "./helper.ts";
import type { Look } from "./look.ts";

const ASK: HelperAsk = { question: "Where is the price set?", files: [], inputs: [] };
/** A helper whose model says these in turn; the last one again after that. */
function helper(replies: string[], look: (look: Look) => string = () => "seen") {
  const prompts: string[] = [], looked: string[] = [], stop = new AbortController();
  return {
    prompts, looked, stop,
    deps: {
      signal: stop.signal,
      text: async (prompt: string) => replies[Math.min(prompts.push(prompt), replies.length) - 1]!,
      look: async (asked: Look) => look(asked),
      looked: (words: string) => void looked.push(words),
    },
  };
}

describe("runHelper", () => {
  it("looks where it asks and answers from what it saw", async () => {
    const one = helper(['{"look":[{"search":"price"},{"read":"a.ts","from":5}]}', '{"answer":"a.ts:5","missing":"who calls it"}'], (look) => ("search" in look ? "a.ts:5" : "5: price"));
    expect(await runHelper(ASK, one.deps)).toEqual({ answer: "a.ts:5", missing: "who calls it" });
    expect(one.looked).toEqual(['searched "price"', "read a.ts from line 5"]);
    expect(one.prompts[1]).toContain("5: price");
  });

  it("is shown named files, given text and earlier answers from the start", async () => {
    const one = helper(['{"answer":"yes"}'], () => "the file");
    await runHelper({ ...ASK, files: ["a.ts"], given: "a mail", form: "yes or no", inputs: [{ name: "first", answer: "forty", missing: "the rest" }] }, one.deps);
    expect(one.prompts).toHaveLength(1);
    for (const part of ["the file", "a mail", "yes or no", "forty", "It could not find out: the rest"]) expect(one.prompts[0]).toContain(part);
  });

  it("asks once more for a reply it cannot read, then says so", async () => {
    expect(await runHelper(ASK, helper(["Sure, let me look!", '```json\n{"answer":"here"}\n```']).deps)).toEqual({ answer: "here" });
    await expect(runHelper(ASK, helper(["Sure!"]).deps)).rejects.toThrow("could not be read");
  });

  it("stops looking at its limit", async () => {
    const one = helper(['{"look":[{"list":"."}]}']);
    await expect(runHelper(ASK, one.deps)).rejects.toThrow("came to no answer");
    expect(one.prompts).toHaveLength(HELPER_CALLS);
    expect(one.prompts.at(-1)).toContain("you cannot look any further");
  });

  it("is shown a bounded amount", async () => {
    const one = helper(['{"look":[{"read":"big"},{"read":"big"},{"read":"big"}]}', '{"answer":"enough"}'], () => "x".repeat(60_000));
    expect(await runHelper(ASK, one.deps)).toEqual({ answer: "enough" });
    expect(one.prompts[1]!.length).toBeLessThan(115_000);
    expect(one.prompts[1]).toContain("as much as you can be");
  });

  it("ends when it is stopped", async () => {
    const one = helper(['{"answer":"late"}']);
    one.stop.abort(new Error("stopped"));
    await expect(runHelper(ASK, one.deps)).rejects.toThrow("stopped");
  });

  it("reads only the two forms", () => {
    expect(parseReply('{"look":[]}')).toBeNull();
    expect(parseReply('{"run":"rm"}')).toBeNull();
    expect(parseReply("no json")).toBeNull();
    expect(parseReply('I think {"answer":"a"} fits')).toEqual({ answer: "a" });
  });
});
