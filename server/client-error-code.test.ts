import { expect, it } from "vitest";

import { clientErrorCode } from "./client-error-code.ts";

it("tells a client that its session ended, and keeps the system's own codes in the server", () => {
  expect(clientErrorCode(Object.assign(new Error("Your session ended; sign in again"), { status: 401, code: "session_ended" }))).toBe("session_ended");
  expect(clientErrorCode(Object.assign(new Error("open failed"), { code: "ENOENT" }))).toBeUndefined();
  for (const other of [new Error("plain"), "text", null, undefined, { code: 5 }]) expect(clientErrorCode(other)).toBeUndefined();
});
