// Spoilers in bot replies are written ||like this|| (the chat-app spelling).
// GFM's ~~text~~ is strikethrough and draws as one; it used to be read as a
// spoiler, which hid struck-through words behind an empty grey pill.
//
// A spoiler is an unbroken run inside one text node: it must start and end
// on a non-space character, so logic written as prose ("a || b || c") and a
// lone "||" stay text. Code is a separate node type, so `a || b` is safe.

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };

const SPOILER = /\|\|(?=\S)([^|\n]*?\S)\|\|/g;

/** The hast attribute the renderer looks for on a <span>. */
export const SPOILER_ATTRIBUTE = "data-spoiler";

function split(value: string): MdNode[] | null {
  const parts: MdNode[] = [];
  let last = 0;
  for (const match of value.matchAll(SPOILER)) {
    if (match.index > last) parts.push({ type: "text", value: value.slice(last, match.index) });
    parts.push({
      type: "spoiler",
      data: { hName: "span", hProperties: { [SPOILER_ATTRIBUTE]: "" } },
      children: [{ type: "text", value: match[1] }],
    });
    last = match.index + match[0].length;
  }
  if (!parts.length) return null;
  if (last < value.length) parts.push({ type: "text", value: value.slice(last) });
  return parts;
}

/** Remark plugin: ||text|| becomes a spoiler span. */
export function remarkSpoilers() {
  return (tree: MdNode) => {
    const visit = (node: MdNode) => {
      if (!node.children) return;
      node.children = node.children.flatMap((child) => {
        if (child.type === "text" && typeof child.value === "string" && child.value.includes("||")) return split(child.value) ?? [child];
        visit(child);
        return [child];
      });
    };
    visit(tree);
  };
}
