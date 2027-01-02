// Hattera's own tools in packs: what each is for, its tools, its rules, and who
// is shown it from the start of a conversation. Everyone else finds it in the
// menu (drivers/more-tools.ts), and its rules come with its tools there.
//
// Every tool stands in exactly one pack (packs.test.ts). A new feature adds a
// pack, or a tool to one: nothing else decides whether a bot is sent it.
//
// A pack shows, it never allows. What a call may do is the server's to say, at
// every call: a tool in the menu is not a forbidden one, and a shown one is not
// a permitted one. What a bot is shown follows from its settings and the kind of
// conversation, never from a message: the list is the start of the engine's
// cached prefix, and one that changes makes it store the whole conversation
// again.
//
// Read by the server and by the process that lists the tools, so it imports
// nothing.

export const CREDENTIAL_PROMPT =
  " If a supported API key is missing for the service actually needed, use request_credential to create a secure credential request. Before requesting a computer-provider key, inspect the configured targets with select_computer; an existing self-hosted VPS does not need Boat credentials. Do not request a different provider's key merely because a task mentions cloud. A freshly QR-paired mobile app or the desktop app can show the secure entry card. Never claim it opened unless the request succeeded, and never ask the user to paste credentials into chat.";
export const THREADS_PROMPT =
  " A thread is one conversation with its own history and its own run; a bot can have several running at once, and the person sees them as rows under that bot. Use start_thread to open one on yourself for separate work, or on a teammate to hand them a job that should run on its own. Use list_threads to see how the ones you opened are going. When you mention a thread to the person, write its title as #Title so it links. Do not use a ticket comment, a note, or a room post as a stand-in for a thread.";
const PROPOSAL_RESULT_PROMPT =
  " Follow the tool result: a change to your own routines, skills, profile or model applies immediately and the person sees it with an Undo; then continue the requested work without asking for another confirmation. A change for another bot may wait for the person. If it reports a pending review, end the turn and wait for the in-app decision. Never claim success before an applied result, and report failures honestly. Full Access does not grant another bot broader permissions.";
export const ROUTINE_PROMPT =
  " If the user explicitly asks to list or review, schedule, run, or change routines, use list_routines and propose_routine or propose_routine_action. Keep run_on omitted or maus to use the bot's current model and configured computer, including its VPS. A routine's box (legacy cloud) destination runs on the bot's cloud computer, not the configured VPS; choose it only when the user explicitly wants the cloud computer. Convert calendar requests such as the first or last day of each month or the second Monday to a five-field cron expression with an explicit IANA timezone; use interval for elapsed every-N-minutes work. Never replace a calendar rule with daily AI date checking or an approximate weekly schedule; clarify ambiguous or unsupported requests." + PROPOSAL_RESULT_PROMPT;
export const LEARN_PROMPT =
  " If the user sends /learn or asks you to save a reusable procedure from this work, use skills_list and skill_manage. Create new skills; update an existing learned skill only when the user explicitly asks to revise that exact name. Include source provenance." + PROPOSAL_RESULT_PROMPT;
export const TEAM_MEMORY_PROMPT =
  " When you learn who someone is, where something lives, what was decided, or what a term or nickname means, propose it with propose_team_memory. Every addition or replacement waits for a workspace admin to confirm a card before it enters shared prompts; do not claim it is remembered before then.";
export const PROFILE_PROMPT =
  " If the user asks you to change who you are — your name, title, description, or standing instructions (SOUL.md) — or to set yourself up, use propose_profile. Hattera has native bot-creation and team-setup tools for Chiefs: use your authorized tools rather than computer control to click through this app. Other bots should ask a reachable Chief through the peer tools; if none is reachable, explain the team-access blocker instead of clicking around it or claiming bots cannot be created programmatically." + PROPOSAL_RESULT_PROMPT;

export interface Pack {
  /** What it is for, as the menu says it. A rule a bot needs before it chooses
   * a tool belongs here: the pack's own rules are read when it is opened. */
  about: string;
  tools: readonly string[];
  /** How its tools are used, sent wherever they are shown. */
  rules?: string;
}

export type PackId = "base" | "teammates" | "helpers" | "runs" | "threads" | "rooms" | "routines" | "profile" | "bots" | "skills" | "team-memory" | "diary" | "keys" | "servers" | "vm";

export const PACKS: Readonly<Record<PackId, Pack>> = {
  base: {
    about: "remember, look things up, hand over a file, choose a computer",
    tools: ["tool_result_read", "create_options_card", "attach_file", "send_voice_note", "select_computer", "list_shared_computers", "shared_computer",
      "session_search", "session_read", "memory_update", "knowledge_search", "knowledge_get", "knowledge_note", "submit_result", "propose_checks"],
  },
  teammates: {
    about: "ask a teammate or give it work",
    tools: ["list_bots", "list_room_targets", "coordinate_bots", "ask_bot", "delegate_bot", "check_delegation", "wait_delegation", "start_thread"],
  },
  helpers: {
    about: "have helpers look through many files or several questions at once, in steps if needed, and get short answers back while you work",
    tools: ["run_helpers"],
  },
  runs: {
    about: "lead work in several parts: choose who and which level does each, follow it, have it checked, bring the results together",
    tools: ["delegate", "route_preview", "list_runs", "get_run", "run_checks", "integrate", "request_review",
      "create_room_thread", "update_task_card", "close_room_thread", "close_discussion"],
  },
  threads: {
    about: "see, stop, retry or close work that was started",
    tools: ["list_threads", "close_thread", "stop_thread", "retry_thread", "cancel_request"],
  },
  rooms: {
    about: "write in a group room or a teammate's chat, make a room or change one",
    tools: ["list_rooms", "post_to_room", "send_to_bot", "create_room", "manage_room"],
  },
  routines: {
    about: "work on a schedule: see, set up, run, change or delete it",
    tools: ["list_routines", "propose_routine", "propose_routine_action"],
    rules: ROUTINE_PROMPT,
  },
  profile: {
    about: "change a bot's name, instructions, folder or model",
    tools: ["propose_profile", "propose_model"],
    rules: PROFILE_PROMPT,
  },
  bots: {
    about: "add or remove bots, set up a team",
    tools: ["create_bot", "list_team_setup", "propose_team_setup", "propose_bot_deletion"],
  },
  skills: {
    about: "save a way of working for later (/learn), or change a saved one",
    tools: ["skills_list", "skill_manage"],
    rules: LEARN_PROMPT,
  },
  "team-memory": {
    about: "when you learn who someone is, where something lives, what was decided or what a name means: propose it for the whole team",
    tools: ["propose_team_memory"],
    rules: TEAM_MEMORY_PROMPT,
  },
  diary: {
    about: "note what happened today",
    tools: ["memory_log"],
  },
  keys: {
    about: "an API key is missing: ask for it on a secure card, never in the chat",
    tools: ["request_credential"],
    rules: CREDENTIAL_PROMPT,
  },
  servers: {
    about: "add a tool server",
    tools: ["add_mcp_server"],
  },
  vm: {
    about: "run a command in the Local VM",
    tools: ["vm_exec"],
  },
};

export const PACK_IDS = Object.keys(PACKS) as PackId[];
export const isPackId = (value: unknown): value is PackId => typeof value === "string" && Object.hasOwn(PACKS, value);

const packOf = new Map<string, PackId>(PACK_IDS.flatMap((id) => PACKS[id].tools.map((tool) => [tool, id] as const)));
/** The pack a tool stands in. */
export const packOfTool = (tool: string): PackId | undefined => packOf.get(tool);

/** `text` for a bot that has only some tools: a sentence that names one it does
 * not have is left out, since its owner did not choose that tool. */
export function withoutMissingTools(text: string, has: (tool: string) => boolean): string {
  const missing = (part: string) => (part.match(/[a-z]+(?:_[a-z]+)+|\bdelegate\b|\bintegrate\b/g) ?? []).some((word) => packOf.has(word) && !has(word));
  return missing(text) ? text.split(/(?<=[.!?])(?=\s+[A-Z])/).filter((sentence) => !missing(sentence)).join("") : text;
}

/** Whether a bot leads, from its team's settings: the Chief of Staff, or a bot
 * bound to the lead role. A team whose roles are filled but that has neither is
 * led by whoever is given the work: its bots that serve no role themselves.
 * Without that, no bot of such a team would be shown how to hand work out. */
export function leadsTeam(botId: string, team: {
  /** The bots of its team, itself included. */
  members: readonly { id: string; chiefOfStaff?: boolean }[];
  roles: readonly { roleId: string; bots: readonly string[] }[];
  leadRole: string;
}): boolean {
  const inTeam = new Set(team.members.map((member) => member.id));
  const chiefs = team.members.filter((member) => member.chiefOfStaff).map((member) => member.id);
  const bound = team.roles.filter((role) => role.roleId === team.leadRole).flatMap((role) => role.bots);
  if (chiefs.includes(botId) || bound.includes(botId)) return true;
  if (chiefs.length || bound.some((id) => inTeam.has(id))) return false;
  const serving = team.roles.flatMap((role) => role.bots).filter((id) => inTeam.has(id));
  return serving.length > 0 && !serving.includes(botId);
}

/** What a bot is, for what it is shown. */
export interface PackReader {
  /** It leads its team (leadsTeam). */
  lead?: boolean;
  /** It keeps the bulletin of the room this conversation is in or works for. */
  keepsRoom?: boolean;
  /** Its computer is the Local VM. */
  localVm?: boolean;
}

/** The packs shown from the start, in their order. */
export function shownPacks(bot: PackReader): PackId[] {
  const shown = new Set<PackId>(["base", "teammates"]);
  if (bot.lead) for (const id of ["helpers", "runs", "threads"] as const) shown.add(id);
  if (bot.keepsRoom) shown.add("rooms");
  if (bot.localVm) shown.add("vm");
  return PACK_IDS.filter((id) => shown.has(id));
}
