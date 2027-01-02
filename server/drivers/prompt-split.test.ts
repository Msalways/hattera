import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CHANGED_PARTS_NOTE, LAUNCH_PROMPT_REUSE_MS, LaunchPrompts, changedPartsText, deletePromptSplitReceipt, promptHalves, promptSplitFingerprints, readPromptSplitReceipt, splitSessionPrompt, toldParts, volatileContextNote, withContextNote, writePromptSplitReceipt } from "./prompt-split.ts";
import type { PromptSplitReceipt } from "./prompt-split.ts";

describe("promptHalves", () => {
  it("reads the split only when a turn carries both halves", () => {
    expect(promptHalves({ system: "all", systemStable: "keep", systemVolatile: "swap" })).toEqual({
      stable: "keep",
      volatile: "swap",
    });
    expect(promptHalves({ system: "all" })).toEqual({ stable: null, volatile: "" });
    expect(promptHalves({ system: "all", systemStable: "keep" })).toEqual({ stable: null, volatile: "" });
    expect(promptHalves({ system: "all", systemVolatile: "swap" })).toEqual({ stable: null, volatile: "" });
  });
});

describe("LaunchPrompts", () => {
  const turn = (volatile: string, stable = "Rules.") => ({ system: `${stable} ${volatile}`, systemStable: stable, systemVolatile: volatile });
  const session = { id: "s1", resumed: true, sameFor: "sonnet" };
  /** One launch the engine took, at time 0. */
  const launched = () => {
    const launches = new LaunchPrompts();
    const { launch, again } = launches.next("t1", turn("Busy: Ana"), { ...session, resumed: false }, 0);
    expect(again).toBe(false);
    launches.used("t1", launch, "s1", 0);
    return { launches, launch };
  };

  it("starts the next process on a conversation from the same bytes, whatever its notes say now", () => {
    const { launches, launch } = launched();
    const next = launches.next("t1", turn("Busy: Ben"), session, LAUNCH_PROMPT_REUSE_MS - 1);
    expect(next).toEqual({ launch, again: true });
    expect(next.launch).toMatchObject({ system: "Rules. Busy: Ana", volatile: "Busy: Ana", told: "Busy: Ana" });
  });

  it.each([
    ["lasting instructions changed", turn("Busy: Ana", "New rules."), session, 1],
    ["another model or account", turn("Busy: Ana"), { ...session, sameFor: "opus" }, 1],
    ["another conversation", turn("Busy: Ana"), { ...session, id: "s2" }, 1],
    ["a conversation that starts over", turn("Busy: Ana"), { ...session, resumed: false }, 1],
    ["the provider's cache has expired", turn("Busy: Ana"), session, LAUNCH_PROMPT_REUSE_MS],
    ["a turn without the split", { system: "Rules. Busy: Ana" }, session, 1],
  ])("makes them fresh for: %s", (_why, next, on, now) => {
    const { launches } = launched();
    const fresh = launches.next("t1", next, on, now);
    expect(fresh.again).toBe(false);
    expect(fresh.launch.system).toBe(next.system);
  });

  it("remembers a turn that ran longer than the limit from its end, though others came and went", () => {
    const { launches, launch } = launched();
    const later = LAUNCH_PROMPT_REUSE_MS + 1;
    launches.next("t2", turn("Busy: Ana"), session, later);
    launches.used("t1", launch, "s1", later);
    expect(launches.next("t1", turn("Busy: Ben"), session, later + 1).again).toBe(true);
  });

  it("keeps conversations apart", () => {
    const { launches } = launched();
    expect(launches.next("t2", turn("Busy: Ana"), session, 1).again).toBe(false);
  });
});

describe("volatileContextNote", () => {
  it("labels the current copy, announces a clearing, and stays quiet for never-set halves", () => {
    expect(volatileContextNote("Memory: likes quiet hours.", false))
      .toBe("Context from Hattera updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours.");
    expect(volatileContextNote("  ", true)).toContain("have been cleared");
    expect(volatileContextNote("", false)).toBe("");
  });
});

describe("withContextNote", () => {
  it("prepends the note, keeps bare text bare, and passes through empty notes", () => {
    expect(withContextNote("note", "text")).toBe("note\n\ntext");
    expect(withContextNote("note", "")).toBe("note");
    expect(withContextNote("", "text")).toBe("text");
  });
});

describe("prompt-split receipts", () => {
  it("round-trips the halves a native session last carried", () => {
    const scope = "test-driver";
    const key = randomUUID();
    expect(readPromptSplitReceipt(scope, key)).toBeNull();
    const receipt = promptSplitFingerprints("stable rules", "memory");
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    expect(readPromptSplitReceipt(scope, randomUUID())).toBeNull();
  });

  it("round-trips the re-anchor turn counter and drops receipts on demand", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), turnsSinceFull: 4 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    deletePromptSplitReceipt(scope, key);
    expect(readPromptSplitReceipt(scope, key)).toBeNull();
    // deleting an unknown receipt is a no-op, not an error
    deletePromptSplitReceipt(scope, key);
    deletePromptSplitReceipt(scope, randomUUID());
  });

  it("round-trips the last reported context size and drops invalid values", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), lastUsed: 167218 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    // non-positive or non-numeric sizes read back as absent
    for (const invalid of [0, -4096, "167218", null, undefined]) {
      writePromptSplitReceipt(scope, key, { ...receipt, lastUsed: invalid } as unknown as PromptSplitReceipt);
      expect(readPromptSplitReceipt(scope, key)?.lastUsed).toBeUndefined();
    }
    deletePromptSplitReceipt(scope, key);
  });

  it("retains the context high-water mark separately from the final report", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), lastUsed: 75000, peakUsed: 100000 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    for (const invalid of [0, -4096, "100000", null, undefined]) {
      writePromptSplitReceipt(scope, key, { ...receipt, peakUsed: invalid } as unknown as PromptSplitReceipt);
      expect(readPromptSplitReceipt(scope, key)?.peakUsed).toBeUndefined();
    }
    deletePromptSplitReceipt(scope, key);
  });
});

describe("splitSessionPrompt", () => {
  const fullSystem = "stable rules.\n\nmemory";

  it("delivers the full prompt to an untracked session, then sends later turns bare", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    expect(first.text).toBe(fullSystem + "\n\nfirst");
    const second = splitSessionPrompt("stable rules.", "memory", first.receipt, fullSystem, "second");
    expect(second.text).toBe("second");
  });

  it("rides a changed volatile half as a labelled note", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    const second = splitSessionPrompt("stable rules.", "moved to Toronto", first.receipt, fullSystem, "second");
    expect(second.text).toBe(
      "Context from Hattera updated since this conversation started; it replaces any earlier copy:\n\nmoved to Toronto\n\nsecond",
    );
  });

  it("announces a cleared volatile half once", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    const cleared = splitSessionPrompt("stable rules.", "", first.receipt, fullSystem, "cleared");
    expect(cleared.text).toContain("have been cleared");
    const still = splitSessionPrompt("stable rules.", "", cleared.receipt, fullSystem, "still");
    expect(still.text).toBe("still");
  });

  it("redelivers an unchanged volatile half on a turn that carries its own mention context", () => {
    const first = splitSessionPrompt("stable rules.", "Tagged: @Testy", null, fullSystem, "first");
    const untagged = splitSessionPrompt("stable rules.", "Tagged: @Testy", first.receipt, fullSystem, "untagged");
    expect(untagged.text).toBe("untagged");
    const tagged = splitSessionPrompt("stable rules.", "Tagged: @Testy", first.receipt, fullSystem, "tagged", true);
    expect(tagged.text).toContain("replaces any earlier copy");
    expect(tagged.text).toContain("Tagged: @Testy");
    expect(tagged.text.endsWith("tagged")).toBe(true);
  });

  it("re-delivers the full prompt when the stable half changes", () => {
    const first = splitSessionPrompt("old rules.", "memory", null, fullSystem, "first");
    const second = splitSessionPrompt("new rules.", "memory", first.receipt, "new rules.\n\nmemory", "second");
    expect(second.text).toBe("new rules.\n\nmemory\n\nsecond");
  });

  it("re-anchors the full prompt after the requested run of bare turns", () => {
    let state = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first", false, 3);
    expect(state.text).toBe(fullSystem + "\n\nfirst");
    expect(state.receipt.turnsSinceFull).toBe(0);
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "second", false, 3);
    expect(state.text).toBe("second");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "third", false, 3);
    expect(state.text).toBe("third");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "fourth", false, 3);
    expect(state.text).toBe("fourth");
    // three bare turns have passed: the next delivery re-anchors
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "fifth", false, 3);
    expect(state.text).toBe(fullSystem + "\n\nfifth");
    expect(state.receipt.turnsSinceFull).toBe(0);
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "sixth", false, 3);
    expect(state.text).toBe("sixth");
  });

  it("never re-anchors unless the caller opts in", () => {
    let state = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    for (let turn = 2; turn <= 20; turn++) {
      state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "turn " + turn);
      expect(state.text).toBe("turn " + turn);
    }
  });

  it("counts a legacy receipt without a turn counter from zero", () => {
    const legacy = promptSplitFingerprints("stable rules.", "memory");
    let state = splitSessionPrompt("stable rules.", "memory", legacy, fullSystem, "first", false, 1);
    expect(state.text).toBe("first");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "second", false, 1);
    expect(state.text).toBe(fullSystem + "\n\nsecond");
  });
});

describe("only what changed is told again", () => {
  const part = (id: string, text: string) => ({ id, label: id.toUpperCase(), text });
  const before = [part("memory", " long rules about memory"), part("jobs", " none"), part("mentions", " Bea")];

  it("names the changed and the gone sections, and leaves out what stands", () => {
    const note = changedPartsText([before[0]!, part("jobs", " one job")], toldParts(before))!;
    expect(note).toBe(`${CHANGED_PARTS_NOTE}\n\n[JOBS] (in place of what began "none")\none job\n\nNo longer true, and nothing takes its place: what began "Bea".`);
  });

  it("points at a section by the words it began with, which is all the conversation has of it", () => {
    const long = part("outstanding", ` You wait for Bea, who does the ${"long ".repeat(20)}report.\nSince noon.`);
    const text = changedPartsText([before[0]!], toldParts([before[0]!, long]))!;
    const quoted = /what began "([^"]+)"/.exec(text)![1]!;
    expect(long.text.trim().startsWith(quoted)).toBe(true);
    expect(text).not.toContain("outstanding");
    // Told before the words were kept: the half goes whole.
    expect(changedPartsText([before[0]!], { ...toldParts([before[0]!]), outstanding: "0123456789abcdef" })).toBeNull();
  });

  it("tells a mention on every turn that has one", () => {
    expect(changedPartsText(before, toldParts(before))).toBeNull();
    expect(changedPartsText(before, toldParts(before), true)).toBe(`${CHANGED_PARTS_NOTE}\n\n[MENTIONS]\nBea`);
  });

  it("goes whole when it is not known what was told, or nothing of it stands", () => {
    expect(changedPartsText(before, undefined)).toBeNull();
    expect(changedPartsText(undefined, toldParts(before))).toBeNull();
    expect(changedPartsText([part("jobs", " new")], toldParts([part("jobs", " old")]))).toBeNull();
  });

  it("holds over a session that keeps its own history", () => {
    const first = splitSessionPrompt("stable", before.map((one) => one.text).join(""), null, "all", "hi", false, 0, before);
    const now = [before[0]!, part("jobs", " one job"), before[2]!];
    const next = splitSessionPrompt("stable", now.map((one) => one.text).join(""), first.receipt, "all", "go on", false, 0, now);
    expect(next.text).toContain("one job");
    expect(next.text).not.toContain("long rules about memory");
    expect(splitSessionPrompt("stable", now.map((one) => one.text).join(""), next.receipt, "all", "again", false, 0, now).text).toBe("again");
  });
});
