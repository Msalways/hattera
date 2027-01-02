// Bring your setup: look at what a person's agent tools have, keep it, take
// it back, and say it clearer (server/routes/bring-setup.ts).
import { z } from "zod";

import type { RewriteChoice, RewriteOffer, SetupAnswer, SetupFoundView, SetupKeepResult, SetupKeptPiece, SetupState, SetupUndoResult, SetupWordsResult } from "../bring-setup.ts";
import { recordWith, route } from "./contract.ts";

const state = recordWith<SetupState>("the setup's state", ["imports", "run"]);
const why = z.array(z.object({ title: z.string(), why: z.string() }));
const kept: z.ZodType<SetupKeepResult> = z.object({ importId: z.string(), rules: z.number(), skills: z.number(), notes: z.number(), failed: why, changed: z.number() });
const undone: z.ZodType<SetupUndoResult> = z.object({ removed: z.number(), stayed: why });
const words: z.ZodType<SetupWordsResult> = z.object({ changed: z.number(), failed: z.array(z.object({ entry: z.string(), title: z.string(), why: z.string() })) });
const pieces = z.object({ pieces: z.array(recordWith<SetupKeptPiece>("a piece", ["id", "kind", "text", "now"])) });

export interface KeepBody { projects: string[]; accepted: string[]; answers: Record<string, SetupAnswer> }
export interface RewriteBody { write: RewriteChoice; check: RewriteChoice; descriptions: boolean }

export const bringSetupRoutes = {
  state: route()("GET", "/api/bring-setup", state),
  look: route<{ projects: string[] }>()("POST", "/api/bring-setup/look", recordWith<SetupFoundView>("what was found", ["tools", "projects", "plan"])),
  keep: route<KeepBody>()("POST", "/api/bring-setup/keep", kept),
  undo: route()("POST", "/api/bring-setup/imports/:id/undo", undone),
  pieces: route()("GET", "/api/bring-setup/imports/:id/pieces", pieces),
  words: route<{ changes: { id: string; text: string | null }[] }>()("POST", "/api/bring-setup/imports/:id/words", words),
  offer: route()("GET", "/api/bring-setup/imports/:id/rewrite", recordWith<RewriteOffer>("a rewrite's models", ["models", "rules", "all"])),
  rewrite: route<RewriteBody>()("POST", "/api/bring-setup/imports/:id/rewrite", state),
  stop: route()("POST", "/api/bring-setup/rewrite/stop", state),
} as const;
