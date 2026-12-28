import { describe, expect, it } from "vitest";
import { isTechnicalError, plainErrorLine } from "./plain-error";

describe("plainErrorLine", () => {
  it.each([
    ["Failed to fetch", "Couldn't reach Hattera. Check that it's running, then try again."],
    ["NetworkError when attempting to fetch resource.", "Couldn't reach Hattera. Check that it's running, then try again."],
    ["fetch failed", "A service that Hattera needs didn't answer. Check the internet connection, then try again."],
    ["Mistral did not answer: the connection failed. (fetch failed, ENOTFOUND)", "Mistral didn't answer. Check the internet connection, then try again."],
    ["My gateway stopped in the middle of its answer: the connection was lost. The steps before it already ran, so ask only for what's left. (terminated, UND_ERR_SOCKET)",
      "The connection to My gateway was lost in the middle of the answer. Try again. The steps before it already ran, so ask only for what's left."],
    ["Groq sent nothing for too long, so Hattera stopped waiting. (Streaming idle timeout elapsed)", "Groq sent nothing for too long. Try again."],
    ["The operation was aborted due to timeout", "That took too long. Try again."],
    ["502 Bad Gateway", "Something went wrong on the other end. Try again."],
    ["500 Internal Server Error", "Something went wrong on the other end. Try again."],
    ["404 Not Found", "That couldn't be found. It may have been removed."],
    ["413 Payload Too Large", "That's too large to send."],
    ["429 Too Many Requests", "Too many requests right now. Wait a moment, then try again."],
    ['API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "The service is busy right now. Try again in a moment."],
    // an overload says only "busy, try again": the engine's own words name
    // nothing a person can act on, and stay under Details
    ["API Error: 529 Overloaded. This is a server-side issue, usually temporary.", "The service is busy right now. Try again in a moment."],
    ["API Error: 503 Service Unavailable. Please retry later.", "The service is busy right now. Try again in a moment."],
    ["API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required.", "Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required."],
    ["OpenRouter HTTP 404: model qwen-9 not found", "model qwen-9 not found"],
    ["HTTP 503", "The service is busy right now. Try again in a moment."],
    ["HTTP 502 Bad Gateway", "Something went wrong on the other end. Try again."],
    ["upstream HTTP 503 Service Unavailable", "The service is busy right now. Try again in a moment."],
    ["EACCES: permission denied, open '/Users/sam/notes.md'", "This computer didn't allow that. Check the file or folder permissions, then try again."],
    ["upstream HTTP 401: {\"error\":{\"message\":\"invalid x-api-key\"}}", "Access was refused. Check the sign-in, then try again."],
    ["read ECONNRESET", "The connection dropped. Try again."],
    ["TypeError: Cannot read properties of undefined (reading 'id')", "Something went wrong. Try again."],
    ["Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON", "Something went wrong. Try again."],
    ["claude exited 3 before result: fake-claude: simulated crash before result", "Something went wrong. Try again."],
    ["rate_limited", "Too many requests right now. Wait a moment, then try again."],
    ["Error\n    at fetchBots (store.tsx:12:3)", "Something went wrong. Try again."],
  ])("reads %j as a plain line", (raw, line) => {
    expect(plainErrorLine(raw)).toBe(line);
  });

  it.each([
    "Clipboard has no image",
    "Add your key in Settings → API keys",
    "Not logged in · Please run /login",
    "rate limited",
    "Your Pro plan includes 2 cloud computers at once. Delete one to start another.",
    "ChatGPT plan usage limit reached (subscription_sharing_usage_limit_exceeded)",
    "no activity for 10 minutes — the turn was stopped",
    "The server returned HTTP 503. Wait for the scheduled maintenance to finish, then try again.",
    "Couldn't undo that change.",
    "",
  ])("keeps a sentence a person can read: %j", (raw) => {
    expect(isTechnicalError(raw)).toBe(false);
    expect(plainErrorLine(raw)).toBeUndefined();
  });
});

it("names the engine whose turn failed for a bare lost connection, and never Hattera", () => {
  expect(plainErrorLine("TypeError: fetch failed", "Pi")).toBe("Pi didn't answer. Check the internet connection, then try again.");
  expect(plainErrorLine("Failed to fetch", "Pi")).toBe("Couldn't reach Hattera. Check that it's running, then try again.");
});
