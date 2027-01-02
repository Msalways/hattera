// Bring your setup, piece 4: where a kept rule goes to live. With Hattera's
// memory on it is a standing rule like any the person gives: for all work, or
// for one project. With memory off a rule for everything goes into About me,
// which every bot reads; a project's rules then have no such place and are
// kept as a skill (keep.ts). Each home can find again what it was given, by
// the key it was given under, so an undo never guesses.
// The home in Hattera's memory is server/knowledge/setup-rules.ts: only that
// folder reads the knowledge tables.
import type { SetupScope } from "../../shared/bring-setup.ts";
import type { HeldRule } from "./plan.ts";

export type Removal = "removed" | "gone" | "changed";

export interface RuleHome {
  /** Written down with each rule: an undo asks the home that has it, also
   * after the person switched memory on or off. */
  id: "memory" | "about-me";
  /** Whether rules of this scope can live here. */
  takes(scope: SetupScope): boolean;
  /** Adds a rule under `key`; the same key twice adds it once. Null, or why not. */
  add(key: string, rule: { text: string; scope: SetupScope }): string | null;
  /** `changed`: the person, or a newer rule, changed it since; it stays. */
  remove(key: string, rule: { text: string; scope: SetupScope }): Removal;
  /** Whether it is still there as it was given. */
  has(key: string, text: string): boolean;
  /** The same rule in other words, where it stood. Null, or why not. */
  reword(from: { key: string; text: string }, to: { key: string; text: string }, scope: SetupScope): string | null;
  held(): HeldRule[];
}

export const CHANGED = "it was changed since";

export const ABOUT_ME_MAX = 24_000;
const FULL = "About me is full";

/** About me: one line (or block) per rule, under no heading of its own, so
 * what the person wrote there stays theirs to order. */
export function aboutMeRuleHome(about: { read(): string; save(text: string): void }): RuleHome {
  const block = (text: string) => `- ${text.replace(/\n/g, "\n  ")}`;
  const at = (whole: string, text: string) => {
    const wanted = block(text);
    for (let index = whole.indexOf(wanted); index >= 0; index = whole.indexOf(wanted, index + 1)) {
      const end = index + wanted.length;
      // Whole lines only: a longer line the person wrote is not this one.
      if ((index === 0 || whole[index - 1] === "\n") && (end === whole.length || whole[end] === "\n") && !/^\n {2}/.test(whole.slice(end))) return index;
    }
    return -1;
  };
  return {
    id: "about-me",
    takes: (scope) => scope.kind === "everywhere",
    add(_key, { text }) {
      const whole = about.read();
      if (at(whole, text) >= 0) return null;
      const next = whole ? `${whole}${whole.endsWith("\n") ? "" : "\n"}${block(text)}` : block(text);
      if (next.length > ABOUT_ME_MAX) return FULL;
      about.save(next);
      return null;
    },
    remove(_key, { text }) {
      const whole = about.read();
      const index = at(whole, text);
      // Reworded or removed by the person: nothing of ours to take back.
      if (index < 0) return "gone";
      const end = index + block(text).length;
      about.save(index > 0 ? whole.slice(0, index - 1) + whole.slice(end) : whole.slice(end).replace(/^\n/, ""));
      return "removed";
    },
    has: (_key, text) => at(about.read(), text) >= 0,
    reword(from, to) {
      const whole = about.read();
      const index = at(whole, from.text);
      if (index < 0) return CHANGED;
      if (at(whole, to.text) >= 0) return "About me says this already";
      const next = whole.slice(0, index) + block(to.text) + whole.slice(index + block(from.text).length);
      if (next.length > ABOUT_ME_MAX) return FULL;
      about.save(next);
      return null;
    },
    held: () => about.read().split(/\n(?! )/).map((line) => line.replace(/^- /, "").replace(/\n {2}/g, "\n").trim()).filter(Boolean).map((text) => ({ text, scope: { kind: "everywhere" } })),
  };
}
