// Skins are pure CSS. Every one of them is a block of custom properties in
// styles.css, selected by a `data-skin` attribute; this module only decides
// which one is active and remembers the choice. Nothing here knows a colour —
// that keeps the two halves from drifting apart, and it means adding a skin is
// one CSS block plus one line in SKINS.

export const SKIN_IDS = [
  "hattera",
  "midnight",
  "atelier",
  "foundry",
  "lagoon",
  "graphite",
  "linen",
  "dusk",
  "daylight",
  "meadow",
] as const;
export type SkinId = (typeof SKIN_IDS)[number];

export type Skin = {
  id: SkinId;
  name: string;
  /** One line, shown under the name in the picker. */
  tagline: string;
};

export const SKINS: readonly Skin[] = [
  { id: "hattera", name: "Hattera", tagline: "Bright workspace, dark navigation, coral actions." },
  { id: "midnight", name: "Midnight", tagline: "The original. Cool and dark." },
  { id: "atelier", name: "Atelier", tagline: "Daylight on paper, warm and quiet." },
  { id: "foundry", name: "Foundry", tagline: "Night shift. Dark, warm, lit in brass." },
  { id: "lagoon", name: "Lagoon", tagline: "Cool daylight. Porcelain and deep teal." },
  { id: "graphite", name: "Graphite", tagline: "Quiet charcoal and softened steel blue." },
  { id: "linen", name: "Linen", tagline: "Clean daylight with a restrained navy accent." },
  { id: "dusk", name: "Dusk", tagline: "Muted plum after dark, calm and low-key." },
  { id: "daylight", name: "Daylight", tagline: "Midnight in reverse. Near-white, ink-black bubbles." },
  { id: "meadow", name: "Meadow", tagline: "Fresh white surfaces with a calm green accent." },
];

export const DEFAULT_SKIN: SkinId = "hattera";

/** "Match system" (F9): a light skin while the computer is in light mode and
 * a dark one while it is in dark mode. Hattera's own light workspace by day,
 * Midnight, the original dark skin, by night. */
export const SYSTEM_SKINS = { light: "hattera", dark: "midnight" } as const satisfies Record<"light" | "dark", SkinId>;
/** What the person picked: one skin, or to follow the system's light or dark. */
export type SkinChoice = SkinId | "system";

const KEY = "omb-skin";

// The input is whatever localStorage handed back — a string this app wrote
// on an earlier run, a value edited by hand, or a leftover from a renamed
// skin. The list is the schema.
function isSkinId(value: unknown): value is SkinId {
  // SAFETY: the assertion only satisfies includes()' parameter type; the
  // check itself is what decides, and a non-member returns false.
  return SKIN_IDS.includes(value as SkinId);
}

// Reaching for localStorage is itself a failure point: on an origin with
// storage blocked the getter throws, and `typeof` alone doesn't shield it.
function getStore(): Storage | undefined {
  try {
    // A bare feature test, not a narrowing of parsed input: in a renderer
    // without storage the identifier is simply not defined.
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** The skin in effect now: the one picked, or the system's pick. */
export function readSkin(): SkinId {
  return resolveSkin(readSkinChoice());
}

/** What the person picked, as stored. */
export function readSkinChoice(): SkinChoice {
  const fallback = typeof window !== "undefined" && window.ogb?.platform ? "midnight" : DEFAULT_SKIN;
  try {
    const stored = getStore()?.getItem(KEY);
    return stored === "system" || isSkinId(stored) ? stored : fallback;
  } catch {
    return fallback;
  }
}

/** Whether the system asks for dark right now (false when it cannot say). */
function systemPrefersDark(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

export function resolveSkin(choice: SkinChoice, prefersDark: boolean = systemPrefersDark()): SkinId {
  return choice === "system" ? SYSTEM_SKINS[prefersDark ? "dark" : "light"] : choice;
}

/** Apply a choice and remember it: a skin, or following the system. */
export function applySkinChoice(choice: SkinChoice): void {
  if (choice !== "system") {
    applySkin(choice);
    return;
  }
  stamp(resolveSkin("system"));
  remember("system");
}

/** While the choice is "system", follow the system's light and dark as it
 * changes (a scheduled dark mode at sunset, say). Returns the unsubscribe. */
export function followSystemScheme(): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const update = () => {
    if (readSkinChoice() === "system") stamp(resolveSkin("system", query.matches));
  };
  query.addEventListener?.("change", update);
  return () => query.removeEventListener?.("change", update);
}

/**
 * Point the document at a skin and remember it. Called once before the first
 * paint (main.tsx) and again on every change from the picker — a stamped
 * attribute rather than a class so it can never collide with Tailwind.
 */
export function applySkin(id: SkinId): void {
  stamp(id);
  remember(id);
}

function remember(choice: SkinChoice): void {
  try {
    getStore()?.setItem(KEY, choice);
  } catch {
    /* quota / private mode — the skin still applies for this session */
  }
}

/** Put a skin on the document (and the native caption overlay). */
function stamp(id: SkinId): void {
  document.documentElement.dataset.skin = id;
  // The one surface CSS cannot reach: on Windows the caption buttons sit in a
  // native overlay the main process paints. Left at the default it stays
  // Midnight-black on a light skin — the "black block in the top-right
  // corner" of issue #454. Best-effort: a browser tab or an older desktop
  // build has no bridge, and the skin still applies without it.
  try {
    void window.ogb?.applySkin?.(id)?.catch(() => undefined);
  } catch {
    /* no bridge */
  }
}
