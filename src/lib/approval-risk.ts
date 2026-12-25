// Whether an approval asks for something that cannot be undone (F5): a shell
// command in the lead review's destructive class (rm, a force push, a hard
// reset, DROP TABLE), or a protocol "delete" call. The card is tinted and says
// so; it never decides anything, the person still does.
import { isDestructiveCommand, SHELL_TOOLS } from "../../shared/destructive-command";

export function isDestructiveApproval(tool: string, command: string | undefined): boolean {
  const bare = tool.replace(/^mcp__.*?__/, "").toLowerCase();
  if (bare === "delete") return true;
  return SHELL_TOOLS.has(bare) && Boolean(command) && isDestructiveCommand(command!);
}
