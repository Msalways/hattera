// 0096 over a hattera.db as 0095 left it: waiting proposals the component
// already has every command of are closed as covered, the rest are kept as
// they were and in order.
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { migration0080CheckProposals } from "./migrations/0080_check_proposals.ts";
import { migration0096CoveredProposals } from "./migrations/0096_covered_proposals.ts";

it("closes the waiting proposals an earlier version left covered, and keeps the others", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE project_components (project_id TEXT, component_id TEXT, commands_json TEXT, PRIMARY KEY (project_id, component_id))");
  db.exec(migration0080CheckProposals.sql!);
  const command = (kind: string, ...cmd: string[]) => ({ kind, cmd, cwdRel: "" });
  db.prepare("INSERT INTO project_components VALUES ('p', 'app', ?)").run(JSON.stringify([{ ...command("test", "npm", "test"), gate: true }]));
  db.prepare("INSERT INTO project_components VALUES ('p', 'web', '[]')").run();
  const add = (id: string, component: string, commands: object[], status = "pending") =>
    db.prepare("INSERT INTO check_proposals (id, project_id, component_id, run_id, bot_id, commands_json, created_at, status, decided_at) VALUES (?, 'p', ?, 'r', 'b', ?, 1, ?, ?)")
      .run(id, component, JSON.stringify(commands.map((entry) => ({ ...entry, why: "w" }))), status, status === "pending" ? null : 5);
  add("z-same", "app", [command("test", "npm", "test")]);
  add("y-kind", "app", [command("check", "npm", "test")]);
  add("x-more", "app", [command("test", "npm", "test"), command("lint", "npm", "run", "lint")]);
  add("w-other", "web", [command("test", "npm", "test")]);
  add("v-done", "app", [command("test", "npm", "test")], "dismissed");
  db.exec(migration0096CoveredProposals.sql!);
  expect(db.prepare("SELECT id, status, decided_at IS NULL AS open FROM check_proposals ORDER BY rowid").all().map((row) => ({ ...row }))).toEqual([
    { id: "z-same", status: "covered", open: 0 }, { id: "y-kind", status: "pending", open: 1 }, { id: "x-more", status: "pending", open: 1 },
    { id: "w-other", status: "pending", open: 1 }, { id: "v-done", status: "dismissed", open: 0 },
  ]);
  db.close();
});
