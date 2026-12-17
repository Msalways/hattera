// UI-53: onboarding names no provider. The providers screen takes every
// name, mark and order from the server's catalog (GET /api/instances), and
// the "quickest" order from each provider's own setup data. This holds the
// onboarding code to check:model-literals with one allowance only, the
// placement word "above" (a catalog provider id is also that ordinary word),
// and its English copy to the same vocabulary.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { UI_ALLOWLIST_PATH, checkModelLiterals, loadUiAllowlist, loadVocabulary } from "./check-model-literals.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let vocabulary;

beforeAll(async () => {
  vocabulary = await loadVocabulary(root);
});

const ONBOARDING = {
  name: "UI-53 onboarding",
  allowlisted: true,
  paths: [
    "src/components/onboarding/WelcomeFlow.tsx",
    "src/components/onboarding/WelcomeGate.tsx",
    "src/components/onboarding/GuidedTour.tsx",
    "src/components/onboarding/beats/",
    "src/components/chat-view/FirstTasks.tsx",
    "src/lib/onboarding.ts",
    "src/lib/guided-tour.ts",
    "src/lib/first-tasks.ts",
  ],
};

describe("onboarding names no provider", () => {
  it("has no engine, vendor or model literal in its code; the only allowance is the placement word", () => {
    const allowlist = loadUiAllowlist(readFileSync(UI_ALLOWLIST_PATH, "utf8"));
    const result = checkModelLiterals({ root, guards: [ONBOARDING], exceptions: [], allowlist, vocabulary });
    expect(result.violations).toEqual([]);
    expect([...new Set(result.hits.map((hit) => hit.literal))]).toEqual(["above"]);
  });

  it("has none in its English copy either", () => {
    const en = JSON.parse(readFileSync(join(root, "src/locales/en.json"), "utf8"));
    const names = new Set([...vocabulary.driverKinds, ...vocabulary.vendors].map((name) => name.toLowerCase()));
    const copy = Object.entries(en).filter(([key]) => key.startsWith("onboarding.providers.") || key.startsWith("onboarding.hello.") || key.startsWith("onboarding.tour.") || key.startsWith("firstTasks."));
    expect(copy.length).toBeGreaterThan(20);
    for (const [key, text] of copy) {
      const words = text.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
      expect(words.filter((word) => names.has(word)), key).toEqual([]);
      expect(vocabulary.modelId.test(text), key).toBe(false);
    }
  });
});
