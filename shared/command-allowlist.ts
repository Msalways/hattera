/** An exact command in one engine instance and working directory. */
export interface CommandAllowlistCandidate {
  command: string;
  cwd: string;
  providerInstanceId: string;
}

export interface CommandAllowlistRule extends CommandAllowlistCandidate {
  id: string;
}

export type CommandAllowRule = CommandAllowlistRule;

export interface CommandAllowlistResponse {
  rules: CommandAllowlistRule[];
  context: { providerInstanceId: string; cwd: string | null };
  supported: boolean;
}

/** A saved command with the bot it belongs to: Settings, Permissions and
 * safety lists every bot's in one place. */
export interface BotCommandAllowlistRule extends CommandAllowlistRule {
  botId: string;
}

/** GET /api/command-allowlist (owner or admin). `readable` is false when the
 * rule store could not be read: no saved command is honoured then. */
export interface AllCommandAllowlistResponse {
  rules: BotCommandAllowlistRule[];
  readable: boolean;
}
