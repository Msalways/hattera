// Whether an approval asks for something that cannot be undone (F5): a shell
// command in the lead review's destructive class (rm, a force push, a hard
// reset, DROP TABLE), or a protocol "delete" call. The card is tinted and says
// so; it never decides anything, the person still does.
import { isDestructiveCommand, SHELL_TOOLS } from "../../shared/destructive-command";

const bareName = (tool: string) => tool.replace(/^mcp__.*?__/, "").toLowerCase();

export const isShellTool = (tool: string): boolean => SHELL_TOOLS.has(bareName(tool));

export function isDestructiveApproval(tool: string, command: string | undefined): boolean {
  if (bareName(tool) === "delete") return true;
  return isShellTool(tool) && Boolean(command) && isDestructiveCommand(command!);
}
