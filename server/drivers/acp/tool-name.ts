// Which tool an ACP permission request is about. The protocol has no field for
// a tool's name: a request carries a kind ("execute", "edit", "other") and a
// title the agent writes. What Hattera may keep a lasting answer for hangs on
// the name (kept-answers.ts), so it is read here, once, from every form the
// agents use:
//
//   mcp__server__tool, mcp:server/tool, mcp.server.tool, mcp: server tool
//   server__tool, server/tool, server:tool, tool (server), a bare tool_name
//   a tool name in the input (tool_name, toolName, tool)
//
// A native action is named by its kind and what it acts on: a command, a file,
// an address, a pattern. Its title is prose, read without the parts that only
// repeat the input, so a file called post.ts does not make an edit a send.

/** Whether the request is for the agent's own shell and for nothing else. The
 * kind alone does not say so: an agent chooses it, and may call a connection's
 * tool that runs something "execute" as well, with a command in its input. So
 * the title must be the command and no more, and nothing may name a tool. */
export function acpOwnShell(toolCall: { kind?: unknown; title?: unknown; rawInput?: unknown } | null | undefined): boolean {
  const { command } = (toolCall?.rawInput ?? {}) as { command?: unknown };
  if (toolCall?.kind !== "execute" || typeof command !== "string" || !command.trim() || typeof toolCall.title !== "string") return false;
  const title = toolCall.title.trim();
  return (title === command.trim() || title === `\`${command.trim()}\``) && acpToolNames(toolCall)?.join() === "shell";
}

/** null: nothing in the request says which tool it is. */
export function acpToolNames(toolCall: { kind?: unknown; title?: unknown; rawInput?: unknown; locations?: unknown } | null | undefined): string[] | null {
  const input = toolCall?.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)
    ? toolCall.rawInput as Record<string, unknown> : {};
  const title = typeof toolCall?.title === "string" ? toolCall.title.trim() : "";
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const inInput = [input.tool_name, input.toolName, input.tool].map(text).filter((name): name is string => name !== undefined);

  const mcp = /^mcp(?:__|[.:])\s*(.+)$/i.exec(title)?.[1];
  if (mcp) return [...inInput, ...mcp.split(/__|[/.:()\s]+/).filter(Boolean)];

  const command = text(input.command);
  if (toolCall?.kind === "execute" && command) {
    const repeats = !title || title.includes(command) || command.includes(title);
    return ["shell", ...inInput, ...(repeats ? [] : [title])];
  }

  const located = (Array.isArray(toolCall?.locations) ? toolCall.locations : [])
    .map((location) => text((location as { path?: unknown } | null)?.path)).filter((path): path is string => path !== undefined);
  const paths = [input.path, input.file_path, input.absolute_path, input.notebook_path].map(text).filter((path): path is string => path !== undefined).concat(located);
  const subjects = [...paths, ...[input.url, input.query, input.pattern].map(text).filter((subject): subject is string => subject !== undefined)];
  const native = ["read", "edit", "delete", "move", "search", "fetch"].includes(String(toolCall?.kind ?? "")) && subjects.length > 0;
  // words of the title that only repeat what the input already says
  let prose = title;
  for (const subject of subjects) prose = prose.split(subject).join(" ");
  prose = prose.split(/\s+/).filter((word) => {
    const bare = word.replace(/^[`'"(]+|[`'"),:]+$/g, "");
    return !(bare && paths.some((path) => path === bare || path.endsWith(`/${bare}`) || path.endsWith(`\\${bare}`)));
  }).join(" ").trim();

  const paired = /^([\w.-]+)\s*\(([^()]+)\)$/.exec(prose) ?? /^([\w-]+)\s*[/:]\s*([\w.-]+)$/.exec(prose);
  const parts = paired ? [paired[1]!, paired[2]!] : /^[\w.-]+$/.test(prose) ? prose.split("__").filter(Boolean) : null;
  if (native) return [...inInput, String(toolCall!.kind), ...(parts ?? (prose ? [prose] : []))];
  if (parts) return [...inInput, ...parts];
  return inInput.length ? [...inInput, ...(prose ? [prose] : [])] : null;
}
