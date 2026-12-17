// H-1: the one confirmation after a package import. A package may say which
// routing role each bot serves and suggest a working folder; its skills land
// switched off. The import grants none of that (package-import.ts: a file
// grants nothing). This module lists what the package suggested as one plan,
// and applies all of it only when an admin confirms:
//
// - Role bindings go through the same role store Settings, AI, Model routing
//   edits (roles.ts patchRoles). A bot is added beside the bots that serve
//   the role now; it replaces them only for the roles the person names in
//   `replaceRoles`. A role this installation does not have is listed and
//   skipped, never created.
// - The package's skills on its bots are switched on.
// - Suggested folders are placed under the one folder the person picks
//   (relative, checked to stay inside it), created when missing.
// - Imported bots stay on their own level. "Put the lead on Approve for me"
//   is the person's own tick; it moves the lead only where its engine has a
//   reviewer (approve-for-me.ts planBot), and on this computer only once the
//   local warning is confirmed, the same rule as for one bot.
// - A confirmed setup is stamped on the bots and not offered again.
import { mkdirSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { planBot, type BotLevels } from "./approve-for-me.ts";
import { validateBotCwd } from "./bot-cwd.ts";
import type { BotRecord } from "./store.ts";
import { PACKAGE_FOLDER_PATTERN } from "../shared/package-format.ts";
import type { ImportSetupChoices, ImportSetupPlan, ImportSetupResult, ImportSetupRole } from "../shared/import-setup.ts";
import type { RolePatch, RolePolicy } from "../shared/routing.ts";

export interface ImportSetupDeps {
  bots(): readonly BotRecord[];
  /** The bot's skills and whether each is on. */
  skills(botId: string): ReadonlyArray<{ name: string; enabled: boolean }>;
  setSkillEnabled(botId: string, name: string, enabled: boolean): { error: string } | object;
  /** The routing roles, or null while the routing spine is off. */
  roles(): readonly RolePolicy[] | null;
  /** Bind bots to roles, all or nothing (the role store's owner edit). */
  bindRoles(patches: readonly RolePatch[]): void;
  /** The lead as Approve for me everywhere reads a bot. */
  levels(bot: BotRecord): BotLevels;
  raiseToApproveForMe(botId: string): void;
  patchBot(botId: string, patch: Pick<BotRecord, "cwd" | "installedPackage">): void;
  /** The lead role's own id. */
  leadRole: string;
}

export class ImportSetupError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ImportSetupError";
    this.status = status;
  }
}

const INSTALL_ID = /^[\w-]{1,64}$/;

/** The bots one import created, by name, so the plan reads the same every time. */
function installBots(deps: ImportSetupDeps, installId: string): BotRecord[] {
  return deps.bots().filter((bot) => bot.installedPackage?.installId === installId && !bot.installedPackage.presetKey)
    .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function rolesPlan(bots: readonly BotRecord[], roles: readonly RolePolicy[] | null, all: readonly BotRecord[]): ImportSetupRole[] {
  const nameOf = (botId: string) => all.find((bot) => bot.id === botId)?.name ?? botId;
  return bots.flatMap((bot) => {
    const roleId = bot.installedPackage?.suggestedRole;
    if (!roleId) return [];
    const role = roles?.find((candidate) => candidate.roleId === roleId);
    return [{
      botId: bot.id,
      botName: bot.name,
      roleId,
      unknownRole: roles !== null && !role,
      spineOff: roles === null,
      alreadyBound: Boolean(role?.bots.includes(bot.id)),
      current: (role?.bots ?? []).filter((botId) => botId !== bot.id).map(nameOf),
    }];
  });
}

/** What the import suggested and is not done yet, or null when there is
 * nothing to confirm (a package that declares no roles or folders, or a
 * setup already confirmed). */
export function planImportSetup(deps: ImportSetupDeps, installId: string): ImportSetupPlan | null {
  if (!INSTALL_ID.test(installId)) return null;
  const bots = installBots(deps, installId);
  if (!bots.length || bots.some((bot) => bot.installedPackage?.setupConfirmedAt !== undefined)) return null;
  // Only a package that declares roles or folders asks for this: an older
  // one imports exactly as before (skills off, switched on one by one).
  if (!bots.some((bot) => bot.installedPackage?.suggestedRole || bot.installedPackage?.suggestedFolder)) return null;
  const roles = rolesPlan(bots, deps.roles(), deps.bots()).filter((row) => !row.alreadyBound);
  const skills = bots.flatMap((bot) => {
    const offered = new Set(bot.installedPackage?.packageSkills ?? []);
    const names = deps.skills(bot.id).filter((skill) => offered.has(skill.name) && !skill.enabled).map((skill) => skill.name).sort();
    return names.length ? [{ botId: bot.id, botName: bot.name, names }] : [];
  });
  const folders = bots.flatMap((bot) => {
    const folder = bot.installedPackage?.suggestedFolder;
    return folder ? [{ botId: bot.id, botName: bot.name, folder }] : [];
  });
  if (!roles.length && !skills.length && !folders.length) return null;
  const leadBot = bots.find((bot) => bot.installedPackage?.suggestedRole === deps.leadRole) ?? bots.find((bot) => bot.chiefOfStaff);
  let lead: ImportSetupPlan["lead"] = null;
  if (leadBot) {
    const outcome = planBot(deps.levels(leadBot));
    lead = {
      botId: leadBot.id,
      botName: leadBot.name,
      engineOffers: outcome !== "no-engine",
      alreadyAtLeast: outcome === "already" || outcome === "higher",
      local: leadBot.computer === "local",
    };
  }
  return { installId, roles, skills, folders, lead };
}

/** Where each suggested folder goes under the person's folder; refuses any
 * that would leave it. */
function placeFolders(base: string, folders: ImportSetupPlan["folders"]): Array<{ botId: string; cwd: string }> {
  return folders.map(({ botId, folder }) => {
    if (!PACKAGE_FOLDER_PATTERN.test(folder)) throw new ImportSetupError(400, `The suggested folder ${folder} is not a plain relative folder.`);
    const cwd = resolve(base, folder);
    const inside = relative(base, cwd);
    if (!inside || inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) {
      throw new ImportSetupError(400, `The suggested folder ${folder} would leave ${base}.`);
    }
    return { botId, cwd };
  });
}

/** Apply everything the plan lists, as the person chose. Checks come first,
 * so a refusal changes nothing. */
export function applyImportSetup(deps: ImportSetupDeps, installId: string, choices: ImportSetupChoices): ImportSetupResult {
  const plan = planImportSetup(deps, installId);
  if (!plan) {
    const known = INSTALL_ID.test(installId) && installBots(deps, installId).length > 0;
    throw new ImportSetupError(known ? 409 : 404, known ? "This import has nothing left to set up." : "There is no such import.");
  }
  // Checks.
  const replace = new Set(choices.replaceRoles ?? []);
  for (const roleId of replace) {
    if (!plan.roles.some((row) => row.roleId === roleId)) throw new ImportSetupError(400, `This import binds no bot to the role ${roleId}.`);
  }
  let placed: Array<{ botId: string; cwd: string }> = [];
  if (plan.folders.length && choices.folder !== undefined && choices.folder !== null && choices.folder.trim()) {
    const base = validateBotCwd(choices.folder);
    if (!base.ok) throw new ImportSetupError(400, base.error);
    placed = placeFolders(base.cwd!, plan.folders);
  }
  const raiseLead = choices.leadApproveForMe === true && plan.lead !== null && !plan.lead.alreadyAtLeast;
  if (raiseLead) {
    if (!plan.lead!.engineOffers) {
      throw new ImportSetupError(400, `${plan.lead!.botName}'s engine has no reviewer of its own, so Approve for me would still ask there. Leave the lead on its level.`);
    }
    if (plan.lead!.local && choices.acknowledgeLocalAuto !== true) {
      throw new ImportSetupError(400, "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)");
    }
  }

  // Roles: one owner edit, all or nothing.
  const roles = deps.roles();
  const bindable = plan.roles.filter((row) => !row.unknownRole && !row.spineOff);
  const bound: ImportSetupResult["bound"] = [];
  if (bindable.length && roles) {
    const next = new Map<string, string[]>();
    for (const row of bindable) {
      const current = next.get(row.roleId) ?? roles.find((role) => role.roleId === row.roleId)!.bots;
      // Bots of this same import that serve the role are never replaced by each other.
      const ours = (botId: string) => bindable.some((other) => other.roleId === row.roleId && other.botId === botId);
      const replaced = replace.has(row.roleId) ? current.filter((botId) => !ours(botId)) : [];
      const kept = replace.has(row.roleId) ? current.filter((botId) => !replaced.includes(botId)) : current;
      next.set(row.roleId, [...new Set([...kept, row.botId])]);
      bound.push({ botId: row.botId, roleId: row.roleId, replaced });
    }
    deps.bindRoles([...next].map(([roleId, bots]) => ({ roleId, bots })));
  }

  const skillsOn: ImportSetupResult["skillsOn"] = [];
  for (const row of plan.skills) {
    for (const name of row.names) {
      const changed = deps.setSkillEnabled(row.botId, name, true);
      if ("error" in changed) throw new Error(`The skill ${name} could not be switched on: ${changed.error}`);
    }
    skillsOn.push({ botId: row.botId, names: row.names });
  }

  for (const { cwd } of placed) {
    mkdirSync(cwd, { recursive: true });
    const checked = validateBotCwd(cwd);
    if (!checked.ok) throw new Error(checked.error);
  }

  if (raiseLead) deps.raiseToApproveForMe(plan.lead!.botId);

  const at = Date.now();
  for (const bot of installBots(deps, installId)) {
    const cwd = placed.find((entry) => entry.botId === bot.id)?.cwd;
    deps.patchBot(bot.id, { ...(cwd ? { cwd } : {}), installedPackage: { ...bot.installedPackage!, setupConfirmedAt: at } });
  }
  return { bound, skillsOn, folders: placed, leadRaised: raiseLead };
}
