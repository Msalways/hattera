// UI-10: the calm skin pass (docs: ui-visual-comfort section 3). No
// coloured glow anywhere, no fixed colours in the Hattera skin's extra
// rules (the contrast check cannot see them), and the mode accents
// crossfade briefly or not at all.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("..", import.meta.url));
const css = readFileSync(join(src, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsxFiles(path);
    return name.endsWith(".tsx") ? [path] : [];
  });
}

/** Split a shadow list at top-level commas. */
function layers(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(current);
      current = "";
    } else current += ch;
  }
  return [...out, current].map((layer) => layer.trim()).filter(Boolean);
}

/** A colour with a hue: a token other than ink, a tinted hex or rgb. */
function tinted(layer: string): boolean {
  if (/var\(--color-(?!ink)[\w-]+\)|shadow-(accent|success|danger|warning)/.test(layer)) return true;
  for (const [, hex] of layer.matchAll(/#([0-9a-f]{6})/gi)) {
    const [r, g, b] = [0, 2, 4].map((i) => hex.slice(i, i + 2));
    if (r !== g || g !== b) return true;
  }
  for (const [, r, g, b] of layer.matchAll(/rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/g)) {
    if (r !== g || g !== b) return true;
  }
  return false;
}

/** A blurred coloured shadow is a glow; a coloured ring or line with no
 * blur (a focus ring, a drop marker) is not. */
function glows(shadow: string): boolean {
  return layers(shadow).some((layer) => {
    if (!tinted(layer)) return false;
    const lengths = [...layer.replace(/\([^)]*\)/g, "").matchAll(/(-?[\d.]+)(px|rem)?/g)].map(([, n]) => Number(n));
    return (lengths[2] ?? 0) > 0;
  });
}

describe("calm skin", () => {
  it("draws no coloured glow in the stylesheet", () => {
    const shadows = [...css.matchAll(/(?:box-shadow|text-shadow|filter)\s*:\s*([^;]+);/g)].map(([, v]) => v);
    expect(shadows.length).toBeGreaterThan(2);
    expect(shadows.filter(glows)).toEqual([]);
  });

  it("draws no coloured glow in any component", () => {
    const found: string[] = [];
    for (const file of tsxFiles(join(src, "components"))) {
      const text = readFileSync(file, "utf8");
      for (const [whole, value] of text.matchAll(/(?:drop-)?shadow-\[([^\]]+)\]/g)) {
        if (glows(value.replace(/_/g, " "))) found.push(`${file.slice(src.length)}: ${whole}`);
      }
      for (const [whole] of text.matchAll(/shadow-(accent|success|danger|warning)\/\d+/g)) {
        found.push(`${file.slice(src.length)}: ${whole}`);
      }
    }
    expect(found).toEqual([]);
  });

  it("catches a glow and lets a ring through", () => {
    expect(glows("0 0 8px 2px rgba(255,86,103,0.45)")).toBe(true);
    expect(glows("0 4px 12px -4px var(--color-accent)")).toBe(true);
    expect(glows("0 0 0 3px color-mix(in oklab, var(--color-accent) 16%, transparent)")).toBe(false);
    expect(glows("0 10px 30px rgba(0,0,0,0.18)")).toBe(false);
  });

  it("keeps fixed colours out of the Hattera skin's extra rules", () => {
    // Token blocks (`--name: #hex`) are what the contrast check measures;
    // a hex in a property is what it cannot see.
    const rules = [...css.matchAll(/(\[data-skin="hattera"\][^{]*)\{([^}]*)\}/g)]
      .flatMap(([, selector, body]) => body.split(";").map((d) => [selector.trim(), d.trim()] as const))
      .filter(([, d]) => d && !d.startsWith("--") && /#[0-9a-f]{3,8}\b/i.test(d));
    expect(rules).toEqual([]);
  });

  it("crossfades the accent family in 150 to 200ms, and instantly under reduced motion", () => {
    for (const token of ["--color-accent", "--color-accent-border", "--color-accent-text", "--color-focus", "--color-bubble-user"]) {
      expect(css).toMatch(new RegExp(`@property ${token} \\{ syntax: "<color>"; inherits: true;`));
    }
    const root = /:root \{\s*transition-property: ([^;]+);\s*transition-duration: (\d+)ms;/.exec(css);
    expect(root).not.toBeNull();
    expect(root![1]).toContain("--color-accent,");
    expect(Number(root![2])).toBeGreaterThanOrEqual(150);
    expect(Number(root![2])).toBeLessThanOrEqual(200);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*:root \{ transition-duration: 0s; \}/);
  });

  it("gives the Hattera skin a Code mode that changes the accent family only", () => {
    const code = /\[data-skin="hattera"\]\[data-mode="code"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const names = [...code.matchAll(/(--[\w-]+)\s*:/g)].map(([, n]) => n);
    expect(names).toContain("--color-accent");
    expect(names.every((n) => /accent|focus|bubble-user|nav-selected/.test(n))).toBe(true);
  });
});
