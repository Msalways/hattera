// After the owner's switch to Hattera's knowledge, v1 text that still
// reaches a prompt passes the screen v2 applies to its own facts.
import { describe, expect, it } from "vitest";

import { heldBackFromPrompts } from "./v1-screen.ts";

describe("heldBackFromPrompts", () => {
  it("holds back health and safety lines, which v2 serves only where the owner grants sensitive facts", () => {
    expect(heldBackFromPrompts("Ravi has epilepsy, keep meetings short")).toBe(true);
    expect(heldBackFromPrompts("Allergic to peanuts")).toBe(true);
    expect(heldBackFromPrompts("Takes medication every morning")).toBe(true);
  });

  it("holds back what v2 never saves at all", () => {
    expect(heldBackFromPrompts("Staging key is sk-ant-api03-Abc1De2Fg3Hi4Jk5Lm6No7Pq8Rs9Tu0Vw")).toBe(true);
  });

  it("lets ordinary team knowledge through", () => {
    expect(heldBackFromPrompts("MissionControlHQ")).toBe(false);
    expect(heldBackFromPrompts("Founder, prefers short updates")).toBe(false);
  });
});
