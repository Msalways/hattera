import { describe, expect, it } from "vitest";

import { engineMemoryOff } from "./engine-memory.ts";

describe("the engine's own memory (memory fix P4)", () => {
  it("is off while Hattera's memory serves the bot, and left alone when the owner turned the bot's memory off", () => {
    expect(engineMemoryOff({})).toBe(true);
    expect(engineMemoryOff({ memoryEnabled: true })).toBe(true);
    expect(engineMemoryOff({ memoryEnabled: false })).toBe(false);
  });
});
