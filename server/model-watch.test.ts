import { beforeEach, describe, expect, it, vi } from "vitest";

import { createModelWatch, type ModelOnTrial } from "./model-watch.ts";

const old = { instanceId: "claude", model: "small" };
const next = { instanceId: "codex", model: "big" };
const trial: ModelOnTrial = { from: old, to: next, byBotId: "chief", threadId: "room", requestId: "r1" };

describe("a bot's first run on a new model", () => {
  const trials = new Map<string, ModelOnTrial>();
  const putBack = vi.fn();
  const watch = createModelWatch({ trial: (id) => trials.get(id), setTrial: (id, value) => { if (value) trials.set(id, value); else trials.delete(id); }, putBack });
  beforeEach(() => { trials.clear(); putBack.mockClear(); watch.changed("nova", trial); });

  it("puts the old model back when the run could not be sent, or ended before the model did anything", () => {
    watch.neverStarted("t1", "nova", next);
    expect(putBack).toHaveBeenCalledExactlyOnceWith("nova", trial);
    watch.changed("nova", trial);
    watch.sent("t1", "nova", next);
    watch.ended("t1", "failed");
    expect(putBack).toHaveBeenCalledTimes(2);
    watch.neverStarted("t1", "nova", next);
    expect(putBack).toHaveBeenCalledTimes(2);
  });

  it("comes back to the last model the bot worked with, past one it never ran on", () => {
    const third = { instanceId: "grok", model: "fast" };
    const second: ModelOnTrial = { ...trial, from: next, to: third, requestId: "r2" };
    watch.changed("nova", second, trial);
    watch.neverStarted("t1", "nova", third);
    expect(putBack).toHaveBeenCalledExactlyOnceWith("nova", { ...second, from: old });
    putBack.mockClear();
    watch.changed("nova", second, { ...trial, to: old });
    watch.neverStarted("t1", "nova", third);
    expect(putBack).toHaveBeenCalledExactlyOnceWith("nova", second);
  });

  it("watches nothing when the second change goes back to the first model", () => {
    watch.changed("nova", { ...trial, from: next, to: old }, trial);
    watch.neverStarted("t1", "nova", old);
    expect(putBack).not.toHaveBeenCalled();
  });

  it("watches another variant of the same model", () => {
    const fast = { ...old, variant: "fast" };
    const variant: ModelOnTrial = { ...trial, to: fast };
    watch.changed("nova", variant);
    watch.neverStarted("t1", "nova", fast);
    expect(putBack).toHaveBeenCalledExactlyOnceWith("nova", variant);
    // A conversation on the old variant says nothing about the new one.
    putBack.mockClear();
    watch.changed("nova", variant);
    watch.sent("t2", "nova", old);
    watch.worked("t2");
    watch.neverStarted("t2", "nova", old);
    expect(putBack).not.toHaveBeenCalled();
    watch.neverStarted("t1", "nova", fast);
    expect(putBack).toHaveBeenCalledOnce();
  });

  it("keeps the new model once it did something, whatever happens later", () => {
    watch.sent("t1", "nova", next);
    watch.worked("t1");
    watch.ended("t1", "failed");
    watch.sent("t1", "nova", next);
    watch.ended("t1", "failed");
    expect(putBack).not.toHaveBeenCalled();
    watch.changed("nova", trial);
    watch.sent("t1", "nova", next);
    watch.ended("t1", "well");
    watch.neverStarted("t1", "nova", next);
    expect(putBack).not.toHaveBeenCalled();
  });

  it("learns nothing from a run on another model, another bot, or one stopped for another reason", () => {
    watch.sent("t1", "nova", old);
    watch.ended("t1", "failed");
    watch.neverStarted("t1", "nova", old);
    watch.neverStarted("t2", "rex", next);
    watch.sent("t1", "nova", next);
    watch.ended("t1", "for another reason");
    expect(putBack).not.toHaveBeenCalled();
    watch.sent("t1", "nova", next);
    watch.ended("t1", "failed");
    expect(putBack).toHaveBeenCalledTimes(1);
  });

  it("does not count a run that was already going when the model changed again", () => {
    watch.sent("t1", "nova", next);
    watch.changed("nova", { ...trial, requestId: "r2" });
    watch.ended("t1", "failed");
    expect(putBack).not.toHaveBeenCalled();
  });
});
