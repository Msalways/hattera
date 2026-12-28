import { expect, it } from "vitest";
import type { NeedsYouHealth, NeedsYouItem } from "../../../shared/api/needs-you";
import { itemLine, mainAction } from "./needs-you-items";

const item = (health: NeedsYouHealth): NeedsYouItem => ({
  id: "health:x", kind: "health", where: null, health, link: "/?settings=advanced", createdAt: 1, mode: "both", blocking: false, durable: true, read: "new",
});

it("says a restart is a restart, never trouble with model routing", () => {
  expect(itemLine(item({ component: "server", status: "restarted" }), "")).toBe("Hattera restarted after an internal error. Interrupted chat turns are not sent again; work one bot handed to another may run again once.");
  expect(itemLine(item({ component: "spine", status: "failing" }), "")).toContain("Model routing");
  expect(itemLine(item({ component: "store", status: "failing" }), "")).toBe("Hattera cannot read or write its own records right now. Bots and chats go on; the rest is tried again until it works.");
  expect(mainAction(item({ component: "server", status: "restarted" }))).toEqual({ kind: "settings" });
});
