import { expect, it } from "vitest";

import type { Routine } from "../../shared/routines";
import { routineTrouble } from "./routine-words";

it("says what is wrong with Hattera's own file and what to do, or only that it cannot be used", () => {
  const words = (file?: "full" | "damaged" | "newer") => routineTrouble({
    enabled: true, starts: [{ kind: "app", id: "mail", app: "postbox", start: "mail-arrived" }],
    notWatching: { since: 0, why: "no-store", app: "Postbox", ...(file ? { file } : {}) },
  } as unknown as Routine);
  expect(words("full")).toContain("sees in Postbox: the disk is full. Make room.");
  expect(words("damaged")).toContain("is damaged. The owner sees in Needs you what to do.");
  expect(words("newer")).toContain("Update Hattera.");
  expect(words()).toContain("cannot use its file for this");
});
