import { describe, expect, it } from "vitest";

import { savedUnlistedModels } from "./saved-models";

const models = { default: "listed-default", options: [{ id: "listed-a", label: "Listed A" }] };

describe("savedUnlistedModels", () => {
  it("returns each saved id the engine does not list, once, labeled by its id", () => {
    expect(savedUnlistedModels(models, ["old-saved", "listed-a", "old-saved", "other-old", undefined, ""])).toEqual([
      { id: "old-saved", label: "old-saved" },
      { id: "other-old", label: "other-old" },
    ]);
  });

  it("counts the catalog default as listed, and has nothing to say without a catalog", () => {
    expect(savedUnlistedModels(models, ["listed-default"])).toEqual([]);
    expect(savedUnlistedModels(undefined, ["old-saved"])).toEqual([]);
  });
});
