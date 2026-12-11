// Contract for sharing a team or a preset as a package file:
// POST /api/teams/export, in its two package modes the UI uses.
import { z } from "zod";
import type { PackageDocument, PackageSummary } from "../package-format.ts";
import { recordWith, route } from "./contract.ts";

export type ShareSkipReason =
  | "picture_too_large" | "picture_invalid" | "pictures_budget" | "stdio_server" | "insecure_address"
  | "files_not_shared" | "lead_not_in_group_chat" | "notes_too_large" | "skill_changed"
  | "skill_conflict" | "bot_skill_limit" | "team_skill_limit" | "preset_empty" | "preset_skill_conflict";

export interface ShareSkip { part: string; reason: ShareSkipReason | string }

export interface ShareChoices {
  team: string;
  name?: string;
  tagline?: string;
  summary?: string;
  release?: string;
  notes?: string;
  /** "all", or the chosen skill names. */
  skills: "all" | string[];
  includeMemory: boolean;
  avatars?: Record<string, string>;
  /** "Include my New bot defaults as a preset", with its prepared picture. */
  includeDefaultsPreset?: boolean;
  presetAvatar?: string;
  dryRun?: boolean;
}

export interface ShareResponse {
  document: PackageDocument;
  filename: string;
  redacted: string[];
  skipped: ShareSkip[];
  summary: PackageSummary;
  choices: { skills: string[] };
}

/** A preset file (kind "library"): the New bot defaults, shared alone. */
export interface PresetExportRequest {
  format: "package";
  version: 2;
  kind: "library";
  name?: string;
  presetName?: string;
  presetDescription?: string;
  presetAvatar?: string;
  release?: string;
  notes?: string;
  includeMemory?: boolean;
  dryRun?: boolean;
}
export type PresetExportResponse = Omit<ShareResponse, "choices">;

const fileFields = {
  document: recordWith<PackageDocument>("a package document", ["format", "version"]),
  filename: z.string(),
  redacted: z.array(z.string()),
  skipped: z.array(z.object({ part: z.string(), reason: z.string() })),
  summary: recordWith<PackageSummary>("a package summary", []),
};
const teamExport: z.ZodType<ShareResponse> = z.object({ ...fileFields, choices: z.object({ skills: z.array(z.string()) }) });
const presetExport: z.ZodType<PresetExportResponse> = z.object(fileFields);

export const teamRoutes = {
  exportTeam: route<ShareChoices & { format: "package"; version: 2 }>()("POST", "/api/teams/export", teamExport),
  exportPreset: route<PresetExportRequest>()("POST", "/api/teams/export", presetExport),
} as const;
