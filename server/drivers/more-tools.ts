// The tools a turn is not shown until it needs one.
//
// Every engine puts the whole tool list before every call to its model, so a
// tool that is hardly ever used is read again at each step of each chat. The
// ones that set Hattera up (routines, bots, profiles, tool servers) are long
// and rare. The agents proxy keeps them out of its list and shows one short
// tool in their place, `more_tools`, which names each of them, tells what one
// takes, and runs it. It is the proxy that does this and no engine's own tool
// search, so it works the same on every engine, also on those with none.
//
// Which tools wait is written here and not worked out from use: the list is
// the start of an engine's cached prefix, so one that changed from chat to chat
// would have the whole conversation stored again, and two bots could no longer
// share it. What a tool is for decides. What a bot does its work with, hands
// work over with, or remembers with is always shown.
//
// Pure: no I/O and no environment. What a call may do is the server's to say
// and does not change: a tool run through here goes the same way as ever.
type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: object }

export const MORE_TOOLS = "more_tools";

/** The tools that wait, each with what it is for in a few words. */
export const WHEN_NEEDED: Readonly<Record<string, string>> = {
  propose_routine: "set up work on a schedule",
  propose_routine_action: "run, pause, change or delete a routine",
  list_routines: "see the routines there are",
  create_bot: "add a bot to the team",
  propose_team_setup: "set up a team of bots",
  propose_bot_deletion: "remove a bot",
  propose_profile: "change a bot's name, instructions or folder",
  propose_model: "change a bot's model",
  create_room: "make a group room",
  add_mcp_server: "add a tool server",
  request_credential: "ask the person for a key without it being shown",
};

const waits = (tool: Tool) => Object.hasOwn(WHEN_NEEDED, tool.name);
const isRecord = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

/** What tools/list answers: the tools always shown, then the one that opens the
 * others. A turn that has none of those is shown its tools as they are. */
export function listedTools(tools: readonly Tool[]): readonly Tool[] {
  const waiting = tools.filter(waits);
  if (!waiting.length) return tools;
  return [...tools.filter((tool) => !waits(tool)), {
    name: MORE_TOOLS,
    description: `More tools of Hattera, for setting things up: ${waiting.map((tool) => `${tool.name} (${WHEN_NEEDED[tool.name]})`).join(", ")}. Give a name alone to read what that tool does and takes, then the name with its arguments to run it. Where your instructions say to use one of these, use it through here.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", enum: waiting.map((tool) => tool.name) },
        arguments: { type: "object", description: "What the tool takes. Leave out to read that first.", additionalProperties: true },
      },
      required: ["name"],
      additionalProperties: false,
    },
  }];
}

/** What one call of more_tools comes to: the tool to run, or what to answer
 * instead, when it asks what a tool takes or cannot be run as it is. */
export function openTool(tools: readonly Tool[], args: unknown): { run: { name: string; arguments: Json } } | { answer: string; isError: boolean } {
  const waiting = tools.filter(waits);
  const asked = isRecord(args) ? args : {};
  const tool = waiting.find((found) => found.name === asked.name);
  if (!tool) return { answer: `${MORE_TOOLS} needs the name of one of these: ${waiting.map((found) => found.name).join(", ")}. Every other tool is in your own list.`, isError: true };
  const about = JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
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
