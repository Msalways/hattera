import type { ModelSelection } from "./wire.ts";

export interface TeamSetupFields {
  name?: string;
  title?: string;
  description?: string;
  soul?: string;
  /** Create only: the folder the new bot's tools work in. "" = private workspace. */
  cwd?: string;
  section?: string;
  modelSelection?: ModelSelection;
  chiefOfStaff?: boolean;
}

export interface TeamSetupOperation {
  action: "create" | "update";
  botId: string;
  threadId?: string;
  fields: TeamSetupFields;
  expectedRevision?: string;
}

export interface TeamSetupResult {
  state: "applied" | "denied" | "cancelled" | "failed";
  bots: Array<{ id: string; name: string; action: "created" | "updated" | "deleted"; section?: string; modelSelection?: ModelSelection; chiefOfStaff?: boolean }>;
  newTeams: string[];
  error?: string;
}

/** The complete, reviewed operation. It never accepts executable permissions. */
export interface TeamSetupRequest {
  version: 1;
  requestId: string;
  botId: string;
  threadId: string;
  reason: string;
  createdAt: number;
  requesterRevision: string;
  operations: TeamSetupOperation[];
  newTeams: string[];
  deletion?: { botId: string; name: string; expectedRevision: string };
  /** The Chief suggested this bot without being asked. It always waits on
   * the card, and a "Not now" answer is remembered in its conversation. */
  suggestion?: true;
  result?: TeamSetupResult;
  resumed?: boolean;
  /** Written when the check let it through: what Undo puts back in each bot
   * (null: the setup made it, so Undo archives it), and how the bot stood
   * right after, so that Undo refuses once it changed. Absent when the old
   * values could not be kept word for word. */
  undo?: { bots: Array<{ botId: string; before: TeamSetupFields | null; appliedRevision: string }> };
}
