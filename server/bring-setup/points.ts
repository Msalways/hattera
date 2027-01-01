// Bring your setup, piece 2: one instruction file as single points, each in
// the person's exact words. A point is a list item with what hangs under it,
// or a paragraph; a code block, and a list its paragraph announces, belong to
// what stands before them. Joined again in order, the points hold every word
// of the file but its headings, which each point carries as its topic.

export interface Point {
  text: string;
  /** The headings above it, outermost first. */
  headings: string[];
}

const FENCE = /^\s*(```+|~~~+)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/;
const ITEM = /^(?:[-*+]|\d+[.)])\s+/;

export function pointsOf(text: string): Point[] {
  const points: Point[] = [];
  const headings: { level: number; title: string }[] = [];
  let lines: string[] = [];
  let open: "item" | "paragraph" | null = null;
  let fence = "";
  let blank = false;
  const close = () => {
    const body = lines.join("\n").trim();
    if (body && !/^(?:[-*_]\s*){3,}$/.test(body)) points.push({ text: body, headings: headings.map((heading) => heading.title) });
    lines = [];
    open = null;
  };
  const announces = () => open === "paragraph" && lines.join("\n").trimEnd().endsWith(":");
  // A comment in the file was never read by its tool.
  for (const line of text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const mark = FENCE.exec(line)?.[1];
    if (fence) {
      lines.push(line);
      if (mark?.startsWith(fence)) fence = "";
      continue;
    }
    if (mark) {
      fence = mark;
      open ??= "paragraph";
      lines.push(...(blank ? [""] : []), line);
      blank = false;
      continue;
    }
    if (!line.trim()) { blank = true; continue; }
    const heading = HEADING.exec(line);
    if (heading) {
      close();
      while (headings.length && headings.at(-1)!.level >= heading[1]!.length) headings.pop();
      headings.push({ level: heading[1]!.length, title: heading[2]! });
    } else if (ITEM.test(line) && !announcedList(lines) && !announces()) {
      close();
      open = "item";
      lines.push(line);
    } else if (blank && !/^\s/.test(line) && !(ITEM.test(line) && (announces() || announcedList(lines)))) {
      close();
      open = "paragraph";
      lines.push(line);
    } else {
      open ??= "paragraph";
      lines.push(...(blank ? [""] : []), line);
    }
    blank = false;
  }
  close();
  return points;
}

/** The lines so far are a paragraph that announced the list being read. */
function announcedList(lines: readonly string[]): boolean {
  const first = lines.findIndex((line) => ITEM.test(line));
  return first > 0 && !ITEM.test(lines[0]!) && lines.slice(0, first).join("\n").trimEnd().endsWith(":");
}

/** A point's words without the list mark in front of them. */
export const withoutMark = (text: string) => text.replace(ITEM, "");
