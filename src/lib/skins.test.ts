// The registry and the stylesheet are two halves of one contract: a skin listed
// here without a matching CSS block renders as whatever was active before, with
// no error anywhere. That failure is silent, so it gets a test.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { SKINS, SKIN_IDS, DEFAULT_SKIN } from "./skins";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../styles.css"),
  "utf8",
);

const blocks = new Set(
  [...css.matchAll(/\[data-skin="([a-z-]+)"\]/g)].map(([, id]) => id),
);

describe("skins", () => {
  it("gives every registered skin a stylesheet block", () => {
    for (const id of SKIN_IDS) expect(blocks).toContain(id);
  });

  it("registers every stylesheet block", () => {
    // SAFETY: the assertion only fits toContain()'s parameter type — the
    // assertion IS the check, and an unregistered block fails the test.
    for (const id of blocks) expect(SKIN_IDS).toContain(id as (typeof SKIN_IDS)[number]);
  });

  it("defines the same tokens in every skin", () => {
    const tokensOf = (id: string) => {
      const body = css.match(new RegExp(`\\[data-skin="${id}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? "";
      return new Set([...body.matchAll(/(--[\w-]+)\s*:/g)].map(([, name]) => name));
    };
    const reference = tokensOf("midnight");
    expect(reference.size).toBeGreaterThan(15);
    expect(reference).toContain("--color-composer-ring");
    for (const id of SKIN_IDS) {
      expect([...reference].filter((t) => !tokensOf(id).has(t))).toEqual([]);
    }
  });

  // RC-8: a skin may change colour, but it must define every semantic colour
  // role itself. An omitted role silently inherits another skin's value (a light
  // skin wearing a dark skin's ring), so each skin block has to carry them.
  const REQUIRED_ROLES = [
    "--color-accent", "--color-focus", "--color-selection", "--color-on", "--color-on-ink",
    "--color-switch-off", "--color-danger", "--color-danger-ink",
  ] as const;
  const roleValues = (id: string) => {
    const body = css.match(new RegExp(`\\[data-skin="${id}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? "";
    return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim().toLowerCase()]));
  };

  it("defines every required colour role in every skin block", () => {
    for (const id of SKIN_IDS) {
      const values = roleValues(id);
      expect(REQUIRED_ROLES.filter((role) => !values.has(role)), id).toEqual([]);
    }
  });

  it("keeps focus, selection, on and error as different roles in every skin", () => {
    for (const id of SKIN_IDS) {
      const v = roleValues(id);
      const colours = ["--color-focus", "--color-selection", "--color-on", "--color-danger"].map((r) => v.get(r));
      expect(new Set(colours).size, id + ": " + colours.join(" ")).toBe(4);
    }
    // the brand coral is emphasis, never the keyboard ring
    expect(roleValues("hattera").get("--color-focus")).not.toBe(roleValues("hattera").get("--color-accent"));
  });

  it("keeps the dark navigation rail on a ring that reads on a dark ground", () => {
    expect(css).toMatch(/\[data-skin="hattera"\] \[data-sidebar\]\s*\{[^}]*--color-focus:\s*#93c5fd/);
  });

  it("selects a code-only light or dark palette in every nearest skin", () => {
    for (const id of SKIN_IDS) {
      const body = css.match(new RegExp(`\\[data-skin="${id}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? "";
      const scheme = ["hattera", "atelier", "lagoon", "linen", "daylight", "meadow"].includes(id) ? "light" : "dark";
      expect(body).toContain(`--code-color-scheme: ${scheme};`);
    }
    expect(css).toMatch(/\.chat-md \.shiki\s*\{\s*color-scheme:\s*var\(--code-color-scheme\);\s*\}/);
  });

  it("adds Meadow without moving or replacing the original eight", () => {
    expect(SKIN_IDS).toContain("meadow");
    expect(SKIN_IDS.slice(1, 9)).toEqual([
      "midnight", "atelier", "foundry", "lagoon", "graphite", "linen", "dusk", "daylight",
    ]);
    expect(DEFAULT_SKIN).toBe("hattera");
  });

  it("gives Meadow's dark bubble its own inverted context", () => {
    expect(css).toMatch(/@scope \(\[data-skin="meadow"\]\) to \(\[data-skin\]\)\s*\{\s*\.bg-bubble-user\s*\{/);
  });

  it("describes each skin exactly once", () => {
    expect(SKINS.map((s) => s.id).sort()).toEqual([...SKIN_IDS].sort());
    for (const skin of SKINS) {
      expect(skin.name.length).toBeGreaterThan(0);
      expect(skin.tagline.length).toBeGreaterThan(0);
    }
  });
});
