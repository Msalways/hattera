// Bring your setup, piece 4: where a kept rule goes to live. With Hattera's
// memory on it is a standing rule like any the person gives: for all work, or
// for one project. With memory off a rule for everything goes into About me,
// which every bot reads; a project's rules then have no such place and are
// kept as a skill (keep.ts). Each home can find again what it was given, by
// the key it was given under, so an undo never guesses.
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import { resolveEntity } from "../knowledge/resolve.ts";
import { STANDING_RULE, type KnowledgeStore } from "../knowledge/store.ts";
import type { SetupScope } from "../../shared/bring-setup.ts";
import type { HeldRule } from "./plan.ts";

export type Removal = "removed" | "gone" | "changed";

export interface RuleHome {
  /** Whether rules of this scope can live here. */
  takes(scope: SetupScope): boolean;
  /** Adds a rule under `key`; the same key twice adds it once. Null, or why not. */
  add(key: string, rule: { text: string; scope: SetupScope }): string | null;
  /** `changed`: the person, or a newer rule, changed it since; it stays. */
  remove(key: string, rule: { text: string; scope: SetupScope }): Removal;
  held(): HeldRule[];
}

const SOURCE = "setup:";
const OWNER = "owner";
const WORK = "work_prefs:owner";

export function memoryRuleHome(db: DatabaseSync, store: KnowledgeStore, projects: () => readonly { id: string; name: string; folders: readonly string[] }[], now: () => number = Date.now): RuleHome {
  const projectOf = (scope: SetupScope) => scope.kind === "project" ? projects().find((project) => project.folders.includes(scope.path)) ?? null : null;
  const factOf = (key: string) => db.prepare(`SELECT f.id, f.status, f.statement FROM episode e JOIN fact_source s ON s.episode_id = e.id JOIN fact f ON f.id = s.fact_id
    WHERE e.source_ref = ? ORDER BY f.id LIMIT 1`).get(`${SOURCE}${key}`) as { id: number; status: string; statement: string } | undefined;
  return {
    takes: (scope) => scope.kind === "everywhere" || projectOf(scope) !== null,
    add(key, { text, scope }) {
      if (factOf(key)) return null;
      const project = projectOf(scope);
      if (scope.kind === "project" && !project) return "this project is not in Hattera";
      const filed = project ? `project:${project.id}` : WORK;
      inTransaction(db, () => {
        const episodeId = store.addEpisode({ kind: "owner_edit", sourceRef: `${SOURCE}${key}`, principal: OWNER, trust: "owner", scope: filed, occurredAt: now(), text, audience: [OWNER] }, "owner");
        const subject = resolveEntity(db, store, project ? { kind: "project", name: project.name, scope: filed } : { kind: "principal", name: OWNER, scope: filed }, "owner");
        store.addFact({ subjectEntityId: subject.id, predicate: STANDING_RULE, object: { literal: text }, statement: text, scope: filed, audience: [OWNER], status: "active", confidence: 1, trust: "owner" },
          [{ episodeId, quotedSpan: text, start: 0, end: text.length }], "owner");
      });
      return null;
    },
    remove(key, { text }) {
      const fact = factOf(key);
      if (!fact || fact.status === "retracted") return "gone";
      if (fact.status !== "active" || fact.statement !== text) return "changed";
      store.setStatus(fact.id, "retracted", "owner");
      return "removed";
    },
    held() {
      const known = new Map(projects().map((project) => [`project:${project.id}`, project.folders]));
      return (db.prepare("SELECT statement, scope FROM fact WHERE predicate = ? AND status = 'active'").all(STANDING_RULE) as { statement: string; scope: string }[])
        .flatMap((row): HeldRule[] => row.scope === WORK ? [{ text: row.statement, scope: { kind: "everywhere" } }]
          : (known.get(row.scope) ?? []).map((path) => ({ text: row.statement, scope: { kind: "project", path } })));
    },
  };
}

export const ABOUT_ME_MAX = 24_000;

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
    takes: (scope) => scope.kind === "everywhere",
    add(_key, { text }) {
      const whole = about.read();
      if (at(whole, text) >= 0) return null;
      const next = whole ? `${whole}${whole.endsWith("\n") ? "" : "\n"}${block(text)}` : block(text);
      if (next.length > ABOUT_ME_MAX) return "About me is full";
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
    held: () => about.read().split(/\n(?! )/).map((line) => line.replace(/^- /, "").replace(/\n {2}/g, "\n").trim()).filter(Boolean).map((text) => ({ text, scope: { kind: "everywhere" } })),
  };
}
