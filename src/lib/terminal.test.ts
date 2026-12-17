// K4: how the Terminal tab words a refusal, and what "Send to chat" adds.
import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { refusalOf, terminalExcerpt } from "./terminal";

describe("the Terminal tab's refusals", () => {
  it("reads the server's code, and calls anything else a failure", () => {
    expect(refusalOf(new ApiError("no", 403, { error: "no", code: "not_owner" }))).toBe("not_owner");
    expect(refusalOf(new ApiError("off", 403, { error: "off", code: "hosted" }))).toBe("hosted");
    expect(refusalOf(new ApiError("odd", 409, { error: "odd", code: "something_new" }))).toBe("failed");
    expect(refusalOf(new Error("network"))).toBe("failed");
  });
});

describe("Send to chat", () => {
  it("adds only the selection, as a labelled block without trailing blank lines", () => {
    expect(terminalExcerpt("$ pnpm test\nFAIL src/a.test.ts\n\n")).toBe("From my terminal:\n```\n$ pnpm test\nFAIL src/a.test.ts\n```");
  });

  it("keeps a selection that itself holds a fence intact", () => {
    expect(terminalExcerpt("```js\nx\n```")).toBe("From my terminal:\n````\n```js\nx\n```\n````");
  });
});
