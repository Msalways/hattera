#!/usr/bin/env node
// Reads the skin blocks out of src/styles.css and measures every text/surface
// pair the components actually produce. Run it after touching a palette:
//
//   pnpm check:contrast
//
// It parses the CSS rather than taking a second copy of the values, so the
// check can never pass against a palette that is no longer the shipped one.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "src/styles.css"), "utf8");

function declarations(body) {
  const tokens = {};
  for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[name] = value.trim();
  }
  return tokens;
}

/** The tokens every skin starts from: the `@theme` defaults plus the bare
 * `:root` block. A skin that does not redefine one of these still SHIPS it,
 * so the check has to measure it — otherwise a token upstream adds is
 * inherited untested by every skin, and the run stays green while a light
 * skin wears a dark skin's focus ring. That is exactly what happened when
 * upstream introduced --color-focus. */
function parseBase(source) {
  const base = {};
  for (const [, body] of source.matchAll(/(?:@theme|:root)\s*\{([^}]*)\}/g)) {
    Object.assign(base, declarations(body));
  }
  return base;
}

/** Every `[data-skin="x"] { … }` block, as id → {token: value}, over the
 * inherited base so a skin is measured as it actually renders. A
 * `[data-skin="x"][data-mode="m"] { … }` block is the same skin in another
 * mode (Personal or Code): it is measured as its own entry, `x/m`, over the
 * skin it belongs to. */
function parseSkins(source) {
  const base = parseBase(source);
  const skins = new Map();
  for (const [, id, body] of source.matchAll(/\[data-skin="([a-z-]+)"\]\s*\{([^}]*)\}/g)) {
    skins.set(id, { ...base, ...declarations(body) });
  }
  return skins;
}

function parseModes(source, skins) {
  const modes = [];
  for (const [, id, mode, body] of source.matchAll(/\[data-skin="([a-z-]+)"\]\[data-mode="([a-z-]+)"\]\s*\{([^}]*)\}/g)) {
    modes.push({ id, mode, overrides: declarations(body), tokens: { ...skins.get(id), ...declarations(body) } });
  }
  return modes;
}

function parseHex(value) {
  const match = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value.trim());
  if (!match) return null;
  const h = match[1];
  const full = h.length <= 4 ? Array.from(h, (c) => c + c).join("") : h;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
    a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
  };
}

/** Foreground alpha composited over an opaque background. */
function flatten(fg, bg) {
  if (fg.a === 1) return fg;
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  };
}

function luminance({ r, g, b }) {
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(fgHex, bgHex) {
  const bg = parseHex(bgHex);
  const parsedFg = parseHex(fgHex);
  if (!parsedFg || !bg || bg.a !== 1) return null;
  const fg = flatten(parsedFg, bg);
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

// Pairs taken from what the components render, not from what looks plausible:
// body copy sits on all five surfaces, the filled accent/danger buttons carry
// their own ink token, and the status colours are used as text on cards.
const SURFACES = ["--color-app", "--color-panel", "--color-raised", "--color-raised-hover", "--color-card", "--color-inset", "--color-composer", "--color-menu"];
const PAIRS = [
  ...SURFACES.map((s) => ["--color-ink", s, 4.5]),
  ...SURFACES.map((s) => ["--color-ink-secondary", s, 4.5]),
  // Quiet text (timestamps, hints, placeholders) has its own token rather
  // than an opacity on the secondary ink: `text-ink-secondary/70` measured
  // 2.6:1 on Linen and was never checked here. It is body-size text, so it
  // is held to the same 4.5:1 on the same surfaces.
  ...SURFACES.map((s) => ["--color-ink-tertiary", s, 4.5]),
  ["--color-bubble-user-ink", "--color-bubble-user", 4.5],
  ["--color-accent-ink", "--color-accent", 4.5],
  ["--color-danger-ink", "--color-danger", 4.5],
  ["--color-success-ink", "--color-success", 4.5],
  ["--color-accent-text", "--color-app", 4.5],
  ["--color-accent-text", "--color-panel", 4.5],
  ["--color-accent-text", "--color-card", 4.5],
  ["--color-danger", "--color-card", 4.5],
  ["--color-success", "--color-card", 4.5],
  ["--color-warning", "--color-card", 4.5],
  // borders and dots are UI components, not text — AA asks 3:1 of them
  ["--color-hairline", "--color-app", 1.5],
  ["--color-accent", "--color-app", 3],
  ["--color-scrollbar", "--color-app", 1.5],
  // The focus ring sits outside the control (outline-offset: 2px), so it
  // lands on whatever surface is behind it — a skin that inherits another
  // skin's ring keeps a colour that was never checked against its ground.
  // WCAG 1.4.11 asks 3:1 of a non-text indicator.
  ["--color-focus", "--color-app", 3],
  ["--color-focus", "--color-panel", 3],
  ["--color-focus", "--color-card", 3],
  // A focused text field paints its own border in the ring colour (the
  // browser outline is off for fields), so the ring also has to clear the
  // fills the fields themselves use.
  ["--color-focus", "--color-inset", 3],
  ["--color-focus", "--color-raised", 3],
  ["--color-focus", "--color-control", 3],
  // Surface against surface. Text contrast alone will not catch a skin that
  // gives two surfaces the same value: Atelier and Lagoon both defined
  // `raised` as the pure white they use for a card, so every chip, hover fill
  // and answered row painted in `raised` on a card was invisible while this
  // file stayed green. A surface is not text — it only has to be seen at all —
  // so the bar is a just-perceptible step rather than a WCAG ratio.
  //
  // `control` is measured against every surface it can land on, which is the
  // whole list: a tone chosen to clear the card and the panel drifted into
  // `inset` instead, and the badges inside an inset row went invisible again.
  ["--color-control", "--color-card", 1.06],
  ["--color-control", "--color-panel", 1.06],
  ["--color-control", "--color-app", 1.04],
  ["--color-control", "--color-inset", 1.04],
  ["--color-control", "--color-raised-hover", 1.04],
  ["--color-raised-hover", "--color-card", 1.04],
  ["--color-inset", "--color-card", 1.04],
  ["--color-card", "--color-app", 1.04],
  ["--color-panel", "--color-app", 1.03],
];

const skins = parseSkins(css);
const modes = parseModes(css, skins);
for (const { id, mode, tokens } of modes) {
  if (!skins.has(id)) {
    console.log(`✗ ${id}/${mode} — a mode block for a skin that does not exist`);
    process.exitCode = 1;
  }
  skins.set(`${id}/${mode}`, tokens);
}
// Midnight faithfully keeps two upstream contrast gaps. They may improve, but
// must not get worse; every other below-target pair is a regression.
const BASELINE_FLOORS = new Map([
  ["midnight|--color-accent-ink|--color-accent", 3.65],
  ["midnight|--color-danger-ink|--color-danger", 3.10],
]);
const BASELINE_DRIFT = 0.01;

let failed = false;
for (const [id, tokens] of skins) {
  const problems = [];
  const missing = [];
  const unmeasurable = [];
  let measured = 0;
  for (const [fg, bg, min] of PAIRS) {
    // A pair we cannot measure is reported, never silently skipped: an
    // unmeasured pair used to be counted as a passing one.
    if (!tokens[fg] || !tokens[bg]) {
      missing.push(!tokens[fg] ? fg : bg);
      continue;
    }
    const ratio = contrast(tokens[fg], tokens[bg]);
    if (ratio === null) {
      unmeasurable.push({ fg, bg, fgValue: tokens[fg], bgValue: tokens[bg] });
      continue;
    }
    measured++;
    if (ratio < min) problems.push({ fg, bg, ratio, min });
  }
  let skinFailed = missing.length > 0 || unmeasurable.length > 0;
  if (missing.length) {
    console.log(`✗ ${id} — undefined token(s): ${[...new Set(missing)].join(", ")}`);
  }
  for (const { fg, bg, fgValue, bgValue } of unmeasurable) {
    console.log(`✗ ${id} — cannot measure ${fg} on ${bg} (${fgValue} on ${bgValue})`);
  }
  if (problems.length === 0) {
    if (!skinFailed) console.log(`✓ ${id} — ${measured} pairs, none below target`);
    if (skinFailed) failed = true;
    continue;
  }
  for (const { fg, bg, ratio } of problems) {
    const floor = BASELINE_FLOORS.get(`${id}|${fg}|${bg}`);
    if (floor === undefined || ratio < floor - BASELINE_DRIFT) skinFailed = true;
  }
  console.log(`${skinFailed ? "✗" : "~"} ${id}${skinFailed ? "" : " (known upstream gaps)"}`);
  for (const { fg, bg, ratio, min } of problems) {
    const floor = BASELINE_FLOORS.get(`${id}|${fg}|${bg}`);
    const baseline = floor === undefined ? "" : `; baseline ${floor.toFixed(2)}:1`;
    console.log(`    ${fg} on ${bg}: ${ratio.toFixed(2)}:1 (needs ${min}:1${baseline})`);
  }
  if (skinFailed) failed = true;
}

// The inverted bubbles (Daylight's ink-black, Meadow's green-black) have
// their own inherited context: the editor, labels, quotes and file chips
// explicitly use these tokens, not parent color.
for (const skinId of ["daylight", "meadow"]) {
  const scope = css.match(new RegExp(`@scope \\(\\[data-skin="${skinId}"\\]\\) to \\(\\[data-skin\\]\\)\\s*\\{\\s*\\.bg-bubble-user\\s*\\{([^}]*)\\}`))?.[1];
  if (!scope) {
    failed = true;
    console.log(`✗ ${skinId} bubble — no @scope block for the inverted bubble`);
    continue;
  }
  const bubble = { ...skins.get(skinId), ...declarations(scope) };
  let bubbleFailed = false;
  for (const [fg, bg] of [
    ["--color-ink", "--color-bubble-user"],
    ["--color-ink-secondary", "--color-bubble-user"],
    ["--color-ink", "--color-raised"],
    ["--color-ink-secondary", "--color-raised-hover"],
    ["--color-ink-secondary", "--color-inset"],
    ["--color-ink-tertiary", "--color-bubble-user"],
    ["--color-ink-tertiary", "--color-raised-hover"],
    ["--color-ink-tertiary", "--color-inset"],
    ["--color-accent", "--color-inset"],
    ["--color-accent-text", "--color-bubble-user"],
    ["--color-ink", "--color-control"],
    ["--color-accent-ink", "--color-accent"],
    ["--color-danger-ink", "--color-danger"],
    ["--color-success-ink", "--color-success"],
  ]) {
    const ratio = contrast(bubble[fg] ?? "", bubble[bg] ?? "");
    if (ratio === null || ratio < 4.5) {
      failed = true;
      bubbleFailed = true;
      console.log(`✗ ${skinId} bubble — ${fg} on ${bg}: ${ratio?.toFixed(2) ?? "unmeasurable"}:1 (needs 4.5:1)`);
    }
  }
  if (!bubbleFailed) console.log(`✓ ${skinId} bubble — editor, controls and paired fills above 4.5:1`);
}

// A skin may carry a dark navigation palette (Hattera's navy sidebar, and
// its phone chat header) as `--nav-*` tokens. The components there read the
// ordinary tokens, remapped, so the same pairs apply.
const NAV_SURFACES = ["--nav-panel", "--nav-card", "--nav-inset", "--nav-raised", "--nav-raised-hover", "--nav-selected"];
for (const [id, tokens] of skins) {
  if (!tokens["--nav-panel"]) continue;
  const pairs = [
    ...NAV_SURFACES.flatMap((s) => [["--nav-ink", s], ["--nav-ink-secondary", s], ["--nav-ink-tertiary", s]]),
    ["--nav-accent-text", "--nav-panel"], ["--nav-accent-text", "--nav-card"],
    ["--nav-ink", "--nav-bubble-user"],
  ];
  const bad = [];
  for (const [fg, bg] of pairs) {
    const ratio = contrast(tokens[fg] ?? "", tokens[bg] ?? "");
    if (ratio === null || ratio < 4.5) bad.push(`${fg} on ${bg}: ${ratio?.toFixed(2) ?? "unmeasurable"}:1`);
  }
  if (bad.length) {
    failed = true;
    console.log(`✗ ${id} navigation — below 4.5:1`);
    for (const line of bad) console.log(`    ${line}`);
  } else {
    console.log(`✓ ${id} navigation — ${pairs.length} pairs, none below target`);
  }
}

// Dark ink (docs: ui-visual-comfort rules 5 and 7). Light text on a dark
// ground reads harsher than the ratio suggests, so dark grounds hold their
// ink between APCA Lc 80 and 90: clear, but not paper-white on near-black.
// Midnight keeps the upstream ink it was sampled from; it may come down to
// the range, not go further out.
function apca(fgHex, bgHex) {
  const fg = parseHex(fgHex);
  const bg = parseHex(bgHex);
  if (!fg || !bg) return null;
  const y = ({ r, g, b }) => {
    const raw = 0.2126729 * (r / 255) ** 2.4 + 0.7151522 * (g / 255) ** 2.4 + 0.072175 * (b / 255) ** 2.4;
    return raw < 0.022 ? raw + (0.022 - raw) ** 1.414 : raw;
  };
  const [yt, yb] = [y(flatten(fg, bg)), y(bg)];
  if (Math.abs(yb - yt) < 0.0005) return 0;
  if (yb > yt) {
    const sapc = (yb ** 0.56 - yt ** 0.57) * 1.14;
    return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
  }
  const sapc = (yb ** 0.65 - yt ** 0.62) * 1.14;
  return sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
}
const DARK_INK_CEILINGS = new Map([["midnight", 106]]);
for (const [id, tokens] of skins) {
  const grounds = [];
  if (tokens["--code-color-scheme"] === "dark") grounds.push(["--color-ink", "--color-app"]);
  if (tokens["--nav-panel"]) grounds.push(["--nav-ink", "--nav-panel"]);
  for (const [fg, bg] of grounds) {
    const lc = Math.abs(apca(tokens[fg] ?? "", tokens[bg] ?? "") ?? 0);
    const ceiling = DARK_INK_CEILINGS.get(id.split("/")[0]) ?? 90;
    if (lc < 80 || lc > ceiling) {
      failed = true;
      console.log(`✗ ${id} — ${fg} on ${bg}: Lc ${lc.toFixed(1)} (needs 80 to ${ceiling})`);
    }
  }
}

// Personal and Code (rules 16 and 17): a mode changes the accent family and
// nothing else, at the same lightness and chroma, so switching reads as a
// change of colour rather than a flash of brightness.
const MODE_TOKENS = new Set(["--color-accent", "--color-accent-border", "--color-accent-text", "--color-focus", "--color-bubble-user", "--nav-accent-text", "--nav-selected"]);
function oklch(hexValue) {
  const c = parseHex(hexValue);
  if (!c) return null;
  const lin = (v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const [r, g, b] = [lin(c.r), lin(c.g), lin(c.b)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B) };
}
for (const { id, mode, overrides, tokens } of modes) {
  const stray = Object.keys(overrides).filter((name) => !MODE_TOKENS.has(name));
  const base = oklch(skins.get(id)?.["--color-accent"] ?? "");
  const own = oklch(tokens["--color-accent"] ?? "");
  const problems = [];
  if (stray.length) problems.push(`changes more than the accent family: ${stray.join(", ")}`);
  if (!base || !own) problems.push("accent is not measurable");
  else if (Math.abs(base.L - own.L) > 0.03 || Math.abs(base.C - own.C) > 0.02) {
    problems.push(`accent L ${own.L.toFixed(3)} C ${own.C.toFixed(3)} vs ${base.L.toFixed(3)} ${base.C.toFixed(3)} (within 0.03 L and 0.02 C)`);
  }
  if (problems.length) {
    failed = true;
    console.log(`✗ ${id}/${mode} — ${problems.join("; ")}`);
  } else {
    console.log(`✓ ${id}/${mode} — accent family only, same lightness and chroma`);
  }
}

process.exit(failed || process.exitCode ? 1 : 0);
