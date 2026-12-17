// File and line references in a bot's reply (UI-42, "a lead that helps"):
// "total.ts line 14", `src/total.ts:14` or `total.ts` become links that open
// the Changes tab's diff of that file at that line, when the file is one the
// chat changed. Anything else stays as written: the remark plugin only marks
// candidates, and the renderer links a mark only when the open chat's
// Changes know the file (CodeRefContext), so "e.g." or "v1.2" never become
// links and a reply about files the chat did not change reads as before.
import { createContext } from "react";

export interface CodeRef {
  path: string;
  line?: number;
}

/** A path with a file extension, then optionally ":14" or " line 14"
 * (", line 14" too). Not glued to a word, a slash or a dot on either side. */
const CODE_REF = /(?<![\w./\\-])((?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d{1,7})(?::\d+)?|,? line (\d{1,7}))?(?![\w/])/g;

/** The hast attributes the renderer reads on a marked <span>. */
export const CODE_REF_PATH = "data-code-ref";
export const CODE_REF_LINE = "data-code-ref-line";

/** Every candidate reference in `text`, with where it sits. */
export function findCodeRefs(text: string): (CodeRef & { index: number; length: number })[] {
  const found: (CodeRef & { index: number; length: number })[] = [];
  for (const match of text.matchAll(CODE_REF)) {
    const line = match[2] ?? match[3];
    found.push({ path: match[1]!, ...(line ? { line: Number(line) } : {}), index: match.index, length: match[0].length });
  }
  return found;
}

/** A whole inline code span that is one reference, else null. */
export function parseCodeRef(text: string): CodeRef | null {
  const trimmed = text.trim();
  const [only] = findCodeRefs(trimmed);
  return only && only.index === 0 && only.length === trimmed.length ? { path: only.path, ...(only.line !== undefined ? { line: only.line } : {}) } : null;
}

/** The changed file a reference names: the same relative path, or a
 * unique file whose path ends with it at a folder boundary ("total.ts" for
 * "src/total.ts"). Two candidates, none, or a leading "./" mismatch: null. */
export function resolveCodeRef(path: string, changed: readonly string[]): string | null {
  const wanted = path.replace(/^\.\//, "");
  if (changed.includes(wanted)) return wanted;
  const matches = changed.filter((candidate) => candidate.endsWith(`/${wanted}`));
  return matches.length === 1 ? matches[0]! : null;
}

/** What the open chat offers its replies: the files it changed and a way to
 * open one at a line. Absent outside a bot chat with Changes. */
export interface CodeRefTarget {
  resolve(path: string): string | null;
  open(path: string, line?: number): void;
}

export const CodeRefContext = createContext<CodeRefTarget | null>(null);

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };

/** Links, images and mentions keep their text as it is. */
const OPAQUE = new Set(["link", "linkReference", "image", "imageReference", "definition", "html", "mention", "threadRef"]);

function markNode(text: string, ref: CodeRef): MdNode {
  return {
    type: "codeRef",
    data: { hName: "span", hProperties: { [CODE_REF_PATH]: ref.path, ...(ref.line !== undefined ? { [CODE_REF_LINE]: String(ref.line) } : {}) } },
    children: [{ type: "text", value: text }],
  };
}

/** Remark plugin: candidate references in prose become marked spans. */
export function remarkCodeRefs() {
  return (tree: MdNode) => {
    const visit = (node: MdNode) => {
      if (!node.children || OPAQUE.has(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || typeof child.value !== "string") {
          visit(child);
          return [child];
        }
        const refs = findCodeRefs(child.value);
        if (!refs.length) return [child];
        const parts: MdNode[] = [];
        let last = 0;
        for (const ref of refs) {
          if (ref.index > last) parts.push({ type: "text", value: child.value.slice(last, ref.index) });
          parts.push(markNode(child.value.slice(ref.index, ref.index + ref.length), ref));
          last = ref.index + ref.length;
        }
        if (last < child.value.length) parts.push({ type: "text", value: child.value.slice(last) });
        return parts;
      });
    };
    visit(tree);
  };
}
