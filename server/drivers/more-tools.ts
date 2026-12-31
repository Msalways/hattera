// The menu: every tool of Hattera's that a bot is not shown from the start, in
// one short tool. It names them by what they are for (packs.ts); asked for one
// by name it answers with what that tool takes and the rules it comes with, and
// with arguments it runs it.
//
// The answer goes to the end of the conversation, so nothing before it changes
// and the engine's cached prefix stays. It works on every engine that can call
// a tool, whether or not the engine can search tools itself.
//
// A tool run from here is the same tool: the proxy calls it by its own name and
// the server decides about it as ever.
import { PACK_IDS, PACKS, packOfTool, withoutMissingTools, type PackId } from "../packs.ts";
import { MENU_TOOL } from "../../shared/tool-scope.ts";

type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: object }

export const MORE_TOOLS = MENU_TOOL;

/** What a bot is shown from the start: whole packs, and the tools its owner
 * chose by name. Without packs everything is shown and there is no menu. */
export interface Shown {
  packs?: ReadonlySet<PackId>;
  chosen?: ReadonlySet<string>;
}

const waits = ({ packs, chosen }: Shown, name: string) => {
  if (!packs || chosen?.has(name)) return false;
  const pack = packOfTool(name);
  // A tool that stands in no pack is shown: forgotten is not hidden.
  return pack !== undefined && !packs.has(pack);
};
const isRecord = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

/** What tools/list answers: the tools shown from the start, then the menu of
 * the others. With nothing in the menu the tools are listed as they are. */
export function listedTools(tools: readonly Tool[], shown: Shown): readonly Tool[] {
  const waiting = tools.filter((tool) => waits(shown, tool.name));
  if (!waiting.length) return tools;
  const lines = PACK_IDS.flatMap((id) => {
    const names = waiting.filter((tool) => packOfTool(tool.name) === id).map((tool) => tool.name);
    return names.length ? [`- ${PACKS[id].about}: ${names.join(", ")}`] : [];
  });
  return [...tools.filter((tool) => !waits(shown, tool.name)), {
    name: MORE_TOOLS,
    description: `More tools of Hattera, by what they are for:\n${lines.join("\n")}\nWhen your instructions name one of these, it is here. Give a name alone to read what the tool takes and how it is used; nothing is run then. Give its arguments too to run it.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The tool's name, from the list above." },
        arguments: { type: "object", description: "What the tool takes. Leave out to read that first.", additionalProperties: true },
      },
      required: ["name"],
      additionalProperties: false,
    },
  }];
}

/** What one call of the menu comes to: the tool to run, or what to answer
 * instead, when it asks what a tool takes or cannot be run as it is. */
export function openTool(tools: readonly Tool[], shown: Shown, args: unknown): { run: { name: string; arguments: Json } } | { answer: string; isError: boolean } {
  const waiting = tools.filter((tool) => waits(shown, tool.name));
  const asked = isRecord(args) ? args : {};
  const tool = waiting.find((found) => found.name === asked.name);
  if (!tool) return { answer: `${MORE_TOOLS} needs the name of one of these: ${waiting.map((found) => found.name).join(", ")}. Every other tool is in your own list.`, isError: true };
  const pack = packOfTool(tool.name);
  const rules = withoutMissingTools((pack && PACKS[pack].rules) ?? "", (name) => tools.some((found) => found.name === name));
  const about = JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }) + (rules ? `\nHow it is used:${rules}` : "");
  if (asked.arguments === undefined || asked.arguments === null) {
    return { answer: `${about}\nNothing was run. Run it with ${MORE_TOOLS}: name "${tool.name}" and its arguments.`, isError: false };
  }
  const given = readArguments(asked.arguments);
  const required = (tool.inputSchema as { required?: readonly string[] }).required ?? [];
  const missing = given ? required.filter((key) => given[key] === undefined) : [];
  if (!given || missing.length) {
    return { answer: `Nothing was run: ${given ? `${tool.name} also needs ${missing.join(", ")}` : "arguments is an object"}. What it takes: ${about}`, isError: true };
  }
  return { run: { name: tool.name, arguments: given } };
}

/** Some engines hand a free object over as its JSON text. */
function readArguments(given: unknown): Json | null {
  if (typeof given !== "string") return isRecord(given) ? given : null;
  try {
    const read: unknown = JSON.parse(given);
    return isRecord(read) ? read : null;
  } catch {
    return null;
  }
}
