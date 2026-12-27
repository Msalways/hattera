import type { WireBot } from "./wire.ts";
import type { RoutineInput } from "./routines.ts";
import type { Level } from "./routing.ts";
import type { ToolScope } from "./tool-scope.ts";
import type { MascotBodyId } from "./mascot-bodies.ts";

/** Data shared by the default template and an individual creation draft. */
export type BotDefaultsProfile = Partial<Pick<WireBot,
  "name" | "title" | "description" | "soul" | "notifications" | "avatarUrl" | "avatarCrop" |
  "color" | "voice" | "speakReplies" | "section" | "modelSelection" |
  "cloudBackend" | "autoStartVps" | "approvalMode" | "alwaysAllow" | "chiefOfStaff" |
  "managedSections" | "approvePeerComms" | "composio" | "browser"
>> & {
  /** A body id, or absent for the default body. A bot's null ("no body
   * chosen") is that same default, so a template never stores it: the
   * server's template parser takes an id only. */
  mascotBody?: MascotBodyId;
  mascotExpression?: string | null;
  computer?: WireBot["computer"] | null;
  cwd?: string | null;
  peers?: string[] | null;
  browserProfile?: string | null;
  /** The servers a new bot starts with; none when absent. */
  mcpServers?: string[];
  toolScope?: ToolScope | null;
  parkDirectMessages?: boolean;
};

/** Only routines that start at a time: a template has no place for an app yet. */
export type BotRoutineTemplate = Omit<RoutineInput, "botId" | "target" | "groupId" | "resultsThreadId" | "level" | "schedule" | "starts" | "onlyIf" | "perHour" | "perDay">
  & { schedule: NonNullable<RoutineInput["schedule"]>; level?: Level };
export interface BotSkillTemplate {
  name: string;
  description: string;
  source: string;
  text: string;
  enabled: boolean;
  warnings: string[];
}
export interface NewBotDefaults {
  profile: BotDefaultsProfile;
  memory: Record<string, string>;
  skills: BotSkillTemplate[];
  routines: BotRoutineTemplate[];
}
