// H-1: what an imported package suggests for its bots beyond persona, shown
// to an admin as one confirmation after the import. Nothing here applies on
// its own: the import itself still adds bots on Ask with skills off, and
// only the confirmation (POST /api/teams/imports/:installId/setup) binds
// roles, turns skills on and sets folders.

/** One bot the package says serves a routing role. */
export interface ImportSetupRole {
  botId: string;
  botName: string;
  roleId: string;
  /** No such role on this installation: listed, never created. */
  unknownRole: boolean;
  /** The routing spine is off, so roles cannot be bound now. */
  spineOff: boolean;
  /** The bot already serves the role. */
  alreadyBound: boolean;
  /** Bots that serve the role now (names), other than this one. Replacing
   * them needs the person's own yes (`replaceRoles`); without it this bot
   * is added beside them. */
  current: string[];
}

/** Skills the package gave one bot that are still off. */
export interface ImportSetupSkills {
  botId: string;
  botName: string;
  names: string[];
}

/** A folder the package suggests for one bot, relative to the folder the
 * person picks. */
export interface ImportSetupFolder {
  botId: string;
  botName: string;
  folder: string;
}

/** The team's lead, for "Put the lead on Approve for me". */
export interface ImportSetupLead {
  botId: string;
  botName: string;
  /** Approve for me runs as its name says on the lead's engine; elsewhere
   * the lead would still ask, so the option is not offered. */
  engineOffers: boolean;
  /** Already on Approve for me or higher. */
  alreadyAtLeast: boolean;
  /** Works on this computer: the local warning must be confirmed first. */
  local: boolean;
}

/** GET /api/teams/imports/:installId/setup, and `setup` on the import's answer. */
export interface ImportSetupPlan {
  installId: string;
  roles: ImportSetupRole[];
  skills: ImportSetupSkills[];
  folders: ImportSetupFolder[];
  lead: ImportSetupLead | null;
}

/** POST /api/teams/imports/:installId/setup: the person's one confirmation. */
export interface ImportSetupChoices {
  /** Role ids whose current bots this import's bot replaces. */
  replaceRoles?: string[];
  /** The folder the suggested folders go under; required when the plan has
   * folders, null or absent leaves folders unset. */
  folder?: string | null;
  /** "Put the lead on Approve for me", unticked unless the person ticks it. */
  leadApproveForMe?: boolean;
  /** The person confirmed the local-computer warning for the lead. */
  acknowledgeLocalAuto?: boolean;
}

/** What the confirmation did. */
export interface ImportSetupResult {
  bound: Array<{ botId: string; roleId: string; replaced: string[] }>;
  skillsOn: Array<{ botId: string; names: string[] }>;
  folders: Array<{ botId: string; cwd: string }>;
  leadRaised: boolean;
}

/** True when the plan has nothing to confirm. */
export function importSetupEmpty(plan: ImportSetupPlan): boolean {
  return !plan.roles.length && !plan.skills.length && !plan.folders.length;
}
