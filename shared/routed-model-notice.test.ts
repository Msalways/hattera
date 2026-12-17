import { describe, expect, it } from "vitest";
import { isRoutedModelNotice, routedModelNoticeName } from "./routed-model-notice";

describe("the routed-model notice", () => {
  it("keeps the words phones show and is recognised again", () => {
    const name = routedModelNoticeName("Fixture · Claude Fable 5", "Pepper");
    expect(name).toBe("notice: This conversation runs on Fixture · Claude Fable 5, picked by model routing for Pepper. Switch it for this conversation in the model menu.");
    expect(isRoutedModelNotice(name)).toBe(true);
  });

  it("does not take another notice for it", () => {
    expect(isRoutedModelNotice("notice: This conversation runs on another model than the one saved.")).toBe(false);
    expect(isRoutedModelNotice("notice: The engine started a fresh session.")).toBe(false);
  });
});
