// Standing rules the owner brings in from a setup they already have: filed,
// found again, reworded and taken back under the key each was given
// (bring-setup/rule-homes.ts has the other home, About me). It reads the
// tables directly because an undo must see a rule in any state, retracted
// ones included. Nothing here reaches a bot: the one caller is the owner's
// own screen (routes/bring-setup.ts refuses a bot's turn), and only work
// rules and the rules of registered projects are read.
import type { DatabaseSync } from "node:sqlite";

import { CHANGED, type RuleHome } from "../bring-setup/rule-homes.ts";
import type { HeldRule } from "../bring-setup/plan.ts";
import type { SetupScope } from "../../shared/bring-setup.ts";
import { inTransaction } from "../routing/transaction.ts";
import { resolveEntity } from "./resolve.ts";
import { STANDING_RULE, type KnowledgeStore } from "./store.ts";

const SOURCE = "setup:";
const OWNER = "owner";
const WORK = "work_prefs:owner";

export function memoryRuleHome(db: DatabaseSync, store: KnowledgeStore, projects: () => readonly { id: string; name: string; folders: readonly string[] }[], now: () => number = Date.now): RuleHome {
  const projectOf = (scope: SetupScope) => scope.kind === "project" ? projects().find((project) => project.folders.includes(scope.path)) ?? null : null;
  const factOf = (key: string) => db.prepare(`SELECT f.id, f.status, f.statement FROM episode e JOIN fact_source s ON s.episode_id = e.id JOIN fact f ON f.id = s.fact_id
    WHERE e.source_ref = ? ORDER BY f.id LIMIT 1`).get(`${SOURCE}${key}`) as { id: number; status: string; statement: string } | undefined;
  const home: RuleHome = {
    id: "memory",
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
    has(key, text) {
      const fact = factOf(key);
      return fact?.status === "active" && fact.statement === text;
    },
    reword(from, to, scope) {
      if (!home.has(from.key, from.text)) return CHANGED;
      return inTransaction(db, () => {
        const why = home.add(to.key, { text: to.text, scope });
        if (why === null) home.remove(from.key, { text: from.text, scope });
        return why;
      });
    },
    held() {
      const known = new Map(projects().map((project) => [`project:${project.id}`, project.folders]));
      return (db.prepare("SELECT statement, scope FROM fact WHERE predicate = ? AND status = 'active'").all(STANDING_RULE) as { statement: string; scope: string }[])
        .flatMap((row): HeldRule[] => row.scope === WORK ? [{ text: row.statement, scope: { kind: "everywhere" } }]
          : (known.get(row.scope) ?? []).map((path) => ({ text: row.statement, scope: { kind: "project", path } })));
    },
  };
  return home;
}
