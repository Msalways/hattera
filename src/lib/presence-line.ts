// The sidebar's presence (UI-20): which ring a bot wears and its one-line
// "now doing", from the bot's own live flags and its SV-03 presence record.
// Pure: BotListItem draws what these return.
import type { Presence, PresenceLine } from "../../shared/api/presence";
import { t } from "@/lib/i18n";

/** The ring around a bot's portrait. None means idle (or a state that has
 * its own quiet dot: queued, waiting on a teammate). */
export type PresenceRing = "working" | "needs_you" | "failed";

export function presenceRing(flags: { working: boolean; waiting: boolean; failed: boolean }): PresenceRing | null {
  if (flags.waiting) return "needs_you";
  if (flags.working) return "working";
  if (flags.failed) return "failed";
  return null;
}

const LINE_CHARS = 80;

function shortSubject(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line;
}

/** The file part of a path, so a narrow row says "total.ts", not the folder. */
function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** "Reading total.ts", "Running pnpm test", "Asks you: apply the fix?". */
export function presenceLineText(line: PresenceLine): string {
  switch (line.kind) {
    case "ask":
      return t("sidebar.now.ask", { text: shortSubject(line.text) });
    case "result":
      return shortSubject(line.text);
    case "tool": {
      const subject = shortSubject(line.subject);
      switch (line.tool) {
        case "read": return t("eventLine.reading", { target: subject.split(", ").map(fileName).join(", ") });
        case "edit": return t("eventLine.editing", { target: fileName(subject) });
        case "command": return t("eventLine.running", { command: subject });
        case "search": return t("eventLine.searching", { query: subject });
        case "helper": return t("sidebar.now.helper", { task: subject });
        case "file_saved": return t("sidebar.now.saving", { name: fileName(subject) });
        case "other": return t("sidebar.now.using", { tool: subject });
      }
    }
  }
}

/** The "now doing" line for a row whose ring is `ring`: the presence line
 * only while it tells the same story as the ring (a tool step while working,
 * an open ask while it needs you). A failed bot keeps its last message as
 * the preview and says why in the ring's label, so it gets none here. Null
 * when there is nothing live to say; the row keeps its own words then. */
export function nowDoing(ring: PresenceRing | null, presence: Presence | null | undefined): string | null {
  const line = presence?.line;
  if (!line || !ring) return null;
  if (ring === "working" && presence.state === "working" && line.kind === "tool") return presenceLineText(line);
  if (ring === "needs_you" && presence.state === "needs_you" && line.kind === "ask") return presenceLineText(line);
  return null;
}
