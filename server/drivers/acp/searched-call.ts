// What an ACP agent's request is about when Hattera searches a plugin's tools
// for it (mcp-directory.ts). The agent then sees search_tools, describe_tool
// and call_tool, and asks before call_tool whichever tool that runs. A card, a
// kept answer and the guard for sends all need the tool that runs, so it is
// read here from the forms the agents use: call_tool's own input, or that
// input inside what the agent calls its arguments.
import { CALL_TOOL, DESCRIBE_TOOL, directoryCallTarget, isDirectoryTool, SEARCH_TOOL } from "../../mcp-directory.ts";
import { isReadOnlyAgentTool } from "../../agent-tool-policy.ts";
import { packOfTool } from "../../packs.ts";
import { MENU_TOOL } from "../../../shared/tool-scope.ts";
import { acpToolNames } from "./tool-name.ts";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined =>
  (value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined);

export type SearchedCall =
  /** Looks something up in the plugin's list of tools, and runs none. */
  | { kind: "reads" }
  /** Runs `tool`; undefined when the request does not say which. `names` is
   * what acpToolNames would say of a request for that tool itself. */
  | { kind: "runs"; tool: string | undefined; input: Fields; names: string[] | null };

const WRAPPERS = ["arguments", "args", "input", "params", "parameters", "tool_input", "toolInput"];

/** The same for Hattera's own menu (more-tools.ts), which runs any of the tools
 * in it: a card is about that tool, and reading what one takes needs none. */
function menuCall(toolCall: { title?: unknown; rawInput?: unknown } | null | undefined, names: readonly string[], title: string): SearchedCall | null {
  const ours = (names.length === 2 && names.includes("agents") && names.includes(MENU_TOOL)) || title.trim() === `agents_${MENU_TOOL}`;
  if (!ours && !new RegExp(`(?:^|[^A-Za-z0-9])${MENU_TOOL}(?![A-Za-z0-9_])`).test(title) && !names.includes(MENU_TOOL)) return null;
  const raw = fields(toolCall?.rawInput);
  for (const given of [raw, ...WRAPPERS.map((name) => fields(raw?.[name]))]) {
    const tool = given?.name;
    if (!given || typeof tool !== "string" || !packOfTool(tool)) continue;
    const nothing = given.arguments === undefined || given.arguments === null;
    if (ours && (nothing || isReadOnlyAgentTool(tool))) return { kind: "reads" };
    return { kind: "runs", tool, input: fields(given.arguments) ?? (nothing ? {} : { arguments: given.arguments }), names: [...names.filter((name) => name !== MENU_TOOL && name !== tool), tool] };
  }
  return { kind: "runs", tool: undefined, input: {}, names: null };
}

/** null: neither about a searched plugin's own three tools nor about the menu. */
export function searchedCall(toolCall: { kind?: unknown; title?: unknown; rawInput?: unknown } | null | undefined, searched: ReadonlySet<string>): SearchedCall | null {
  const title = typeof toolCall?.title === "string" ? toolCall.title : "";
  const names = acpToolNames(toolCall) ?? [];
  if (names.includes("shell")) return null;
  const menu = menuCall(toolCall, names, title);
  if (menu || !searched.size) return menu;
  // Also as sales_call_tool, the way some agents join a server and its tool.
  if (names.includes(CALL_TOOL) || new RegExp(`(?:^|[^A-Za-z0-9])${CALL_TOOL}(?![A-Za-z0-9_])`).test(title)) {
    const raw = fields(toolCall?.rawInput);
    for (const given of [raw, ...WRAPPERS.map((name) => fields(raw?.[name]))]) {
      const tool = directoryCallTarget(CALL_TOOL, given);
      if (!given || !tool || isDirectoryTool(tool) || searched.has(tool)) continue;
      const others = names.filter((name) => name !== CALL_TOOL && name !== tool && !name.endsWith(`_${CALL_TOOL}`));
      return { kind: "runs", tool, input: fields(given.arguments) ?? {}, names: [...others, tool] };
    }
    return { kind: "runs", tool: undefined, input: {}, names: null };
  }
  // No card is shown for a look at the list, so both the plugin and the tool
  // have to be named, and nothing else.
  const plain = names.length === 2 ? new Set(names) : undefined;
  for (const server of searched) for (const tool of [SEARCH_TOOL, DESCRIBE_TOOL]) {
    if ((plain?.has(server) && plain.has(tool)) || title.trim() === `${server}_${tool}`) return { kind: "reads" };
  }
  return null;
}
