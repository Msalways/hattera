import { describe, expect, it } from "vitest";

import { readAppStart } from "./routine-starts.ts";

const mail = { kind: "app", app: "postbox", start: "mail-arrived", connection: "invented:mine" };

describe("a start in an app", () => {
  it("is read into its normal form", () => {
    expect(readAppStart({ ...mail, settings: { folder: "inbox", unread: true, empty: null }, everyMinutes: 5 }, 1))
      .toEqual({ kind: "app", id: "start-2", app: "postbox", start: "mail-arrived", connection: "invented:mine", settings: { folder: "inbox", unread: true } });
  });
  it("keeps how often to look when that is not the usual", () => {
    expect(readAppStart({ ...mail, id: "mail", everyMinutes: 30 }, 0)).toMatchObject({ id: "mail", everyMinutes: 30 });
  });
  it("may lack a connection, as after an import", () => {
    expect(readAppStart({ kind: "app", app: "codehost", start: "request-opened" }, 0)).toEqual({ kind: "app", id: "start-1", app: "codehost", start: "request-opened" });
  });
  it.each([
    [{ ...mail, app: "" }], [{ ...mail, start: undefined }], [{ ...mail, id: "No Name" }], [{ ...mail, everyMinutes: 1 }],
    [{ ...mail, settings: ["x"] }], [{ ...mail, settings: { nested: { a: 1 } } }], [{ ...mail, app: "a\nb" }], [{ ...mail, confined: false }],
  ])("refuses %j", (raw) => {
    expect(() => readAppStart(raw as Record<string, unknown>, 0)).toThrow(/^[A-Z]/);
  });
});
