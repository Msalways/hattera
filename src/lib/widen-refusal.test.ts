import { describe, expect, it } from "vitest";

import { ApiError } from "./api";
import { errorText, widenRefusalText } from "./widen-refusal";

const refusal = (workingBots: unknown) => new ApiError("server words", 409, { error: "server words", code: "widen_needs_person", workingBots });

describe("the widening refusal in words", () => {
  const ways = (servingTerminal: boolean | null, openCommand: boolean, port = 8799) => ({ servingTerminal, openCommand, port, setupCode: "none", accountSignIn: false, pairingCode: false });
  const text = (workingBots: string[], signIn?: unknown) => widenRefusalText(new ApiError("server words", 409, { error: "server words", code: "widen_needs_person", workingBots, signIn }), "en")!;

  it("names the bot at work and only the ways to sign in that the server has", () => {
    expect(text(["Lumen"], ways(true, true))).toMatch(/^Lumen is working, and this browser is not signed in/);
    const after = (signIn?: unknown) => text(["Lumen"], signIn).replace(/^.*not from a bot\. /, "");
    expect(after(ways(true, true))).toBe("Sign in this browser: press Enter in the terminal where Hattera runs, or run hattera open once no bot is working. Or stop the bot and try again.");
    expect(after(ways(true, false))).toBe("Sign in this browser: press Enter in the terminal where Hattera runs. Or stop the bot and try again.");
    expect(after(ways(false, true))).toBe("Sign in this browser: run hattera open once no bot is working. Or stop the bot and try again.");
    expect(after(ways(false, true, 9321))).toContain("run hattera open --port 9321 once");
    // Neither way, and a server that does not say, name none.
    for (const signIn of [ways(false, false), ways(null, false), null, undefined, { servingTerminal: true }]) expect(after(signIn)).toBe("Stop the bot and try again.");
    expect(text(["Lumen", "Pip"], ways(false, true))).toMatch(/Or stop the bots and try again\.$/);
    expect(text(["Lumen", "Pip"])).toMatch(/Stop the bots and try again\.$/);
  });

  it("lists several bots, and copes with none named", () => {
    expect(widenRefusalText(refusal(["Lumen", "Pip"]), "en")).toMatch(/^Lumen and Pip are working/);
    expect(widenRefusalText(refusal([]), "en")).toMatch(/^A bot is working/);
    expect(widenRefusalText(refusal("Lumen"), "en")).toMatch(/^A bot is working/);
  });

  it("leaves every other error as it was", () => {
    expect(widenRefusalText(new ApiError("no such bot", 404, { error: "no such bot" }))).toBeNull();
    expect(errorText(new ApiError("no such bot", 404, { error: "no such bot" }))).toBe("no such bot");
    expect(errorText(new Error("offline"))).toBe("offline");
    expect(errorText("plain")).toBe("plain");
    expect(errorText(refusal(["Ada"]))).toMatch(/^Ada is working/);
  });
});
