import { describe, expect, it } from "vitest";

import { ApiError } from "./api";
import { errorText, widenRefusalText } from "./widen-refusal";

const refusal = (workingBots: unknown) => new ApiError("server words", 409, { error: "server words", code: "widen_needs_person", workingBots });

describe("the widening refusal in words", () => {
  it("names the bot at work and offers signing this browser in", () => {
    const text = widenRefusalText(refusal(["Lumen"]), "en");
    expect(text).toMatch(/^Lumen is working, and this browser is not signed in/);
    expect(text).toContain("press Enter in the terminal where Hattera runs, or run hattera open once no bot is working");
    expect(text).toContain("Or stop the bot and try again.");
  });

  it("lists several bots, and copes with none named", () => {
    expect(widenRefusalText(refusal(["Lumen", "Pip"]), "en")).toMatch(/^Lumen and Pip are working/);
    expect(widenRefusalText(refusal([]), "en")).toMatch(/^A bot is working/);
    expect(widenRefusalText(refusal("Lumen"), "en")).toMatch(/^A bot is working/);
  });

  it("names no terminal when the server has none, for one bot and several", () => {
    const persistent = (workingBots: string[]) => widenRefusalText(new ApiError("server words", 409, { error: "server words", code: "widen_needs_person", workingBots, servingTerminal: false }), "en");
    expect(persistent(["Lumen"])).toMatch(/^Lumen is working.* Sign in this browser: run hattera open once no bot is working\. Or stop the bot and try again\.$/);
    expect(persistent(["Lumen", "Pip"])).toMatch(/^Lumen and Pip are working.* Or stop the bots and try again\.$/);
    expect(persistent(["Lumen"])).not.toMatch(/terminal|press Enter/i);
    expect(persistent(["Lumen", "Pip"])).not.toMatch(/terminal|press Enter/i);
  });

  it("names the server's port in the command, when it is not the default", () => {
    const on = (port: number, servingTerminal: boolean) => widenRefusalText(new ApiError("server words", 409, { error: "server words", code: "widen_needs_person", workingBots: ["Lumen"], servingTerminal, port }), "en");
    for (const servingTerminal of [true, false]) {
      expect(on(9321, servingTerminal)).toContain("run hattera open --port 9321 once no bot is working");
      expect(on(8799, servingTerminal)).toContain("run hattera open once no bot is working");
    }
  });

  it("leaves every other error as it was", () => {
    expect(widenRefusalText(new ApiError("no such bot", 404, { error: "no such bot" }))).toBeNull();
    expect(errorText(new ApiError("no such bot", 404, { error: "no such bot" }))).toBe("no such bot");
    expect(errorText(new Error("offline"))).toBe("offline");
    expect(errorText("plain")).toBe("plain");
    expect(errorText(refusal(["Ada"]))).toMatch(/^Ada is working/);
  });
});
