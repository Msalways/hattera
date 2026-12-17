// The bot settings dialog's section rail — one entry per BotSettingsSection,
// in the fixed order the rail renders them. Search filters against label
// plus keywords, the same convention as the app SettingsModal's SECTIONS.
// "slack" is listed here but shown only when the server offers a link to the
// organisation's Admin (BotSettingsDialog filters it out otherwise), and
// "visibility" only to an admin in a browser (never in the desktop app).
import {
  BookOpen,
  Brain,
  CalendarClock,
  Coins,
  Cpu,
  Eye,
  History,
  LayoutDashboard,
  type LucideIcon,
  Mic,
  Network,
  ShieldCheck,
  Slack,
  Sparkles,
  User,
} from "lucide-react";

import type { BotSettingsSection } from "@/state/store";
import type { LocaleKey } from "@/locales";

/** `labelKey`, when present, is the translated label (read at render time);
 * `label` stays the English fallback and search text. */
export const BOT_SECTIONS: Array<{
  id: BotSettingsSection;
  label: string;
  labelKey?: LocaleKey;
  icon: LucideIcon;
  keywords: string[];
}> = [
  { id: "overview", label: "Overview", icon: LayoutDashboard, keywords: ["summary", "status", "what it does", "won't", "prompt", "what the model sees"] },
  { id: "identity", label: "Identity", icon: User, keywords: ["name", "title", "avatar", "blurb", "instructions"] },
  { id: "slack", label: "Slack", icon: Slack, keywords: ["slack", "slack app", "admin", "message", "direct messages", "mentions"] },
  { id: "soul", label: "Instructions", labelKey: "botSettings.section.instructions", icon: Sparkles, keywords: ["standing instructions", "instructions", "persona", "rules", "soul.md"] },
  { id: "skills", label: "Skills", icon: BookOpen, keywords: ["skills", "learned", "procedures", "teach"] },
  { id: "memory", label: "Memory", icon: Brain, keywords: ["memory", "notes", "remember", "topics"] },
  { id: "routines", label: "Routines", icon: CalendarClock, keywords: ["schedule", "routines", "cron", "tasks"] },
  { id: "access", label: "Access", icon: Network, keywords: ["works on", "computer", "vm", "cloud", "vps", "folder", "workspace", "browser", "connected apps", "composio", "webhooks", "always allow", "grants", "tool selection", "tools", "mcp", "allow", "exclude"] },
  { id: "model", label: "Model", icon: Cpu, keywords: ["engine", "model", "provider", "cli", "effort"] },
  { id: "permissions", label: "Permissions", icon: ShieldCheck, keywords: ["auto mode", "approve", "auto approve", "review", "routine approvals", "peers", "contact", "coordination", "chief of staff", "section"] },
  { id: "voice", label: "Voice & alerts", icon: Mic, keywords: ["voice", "alerts", "notifications", "speak"] },
  { id: "visibility", label: "Who can see it", labelKey: "botSettings.visibility.title", icon: Eye, keywords: ["visibility", "who can see", "private", "people", "admins", "members", "access", "hide"] },
  { id: "history", label: "History", icon: History, keywords: ["history", "changes", "undo", "rollback", "log"] },
  { id: "usage", label: "Usage", icon: Coins, keywords: ["tokens", "cost", "billing"] },
];

/** The bot page's rows (UI-51): the sections above folded into fewer, each
 * page stacking its sections in order. A page's id is its first section's,
 * so a deep link to any section opens the page that holds it. */
export type BotSettingsPage = {
  id: BotSettingsSection;
  label: string;
  labelKey?: LocaleKey;
  icon: LucideIcon;
  sections: BotSettingsSection[];
};

export const BOT_PAGES: BotSettingsPage[] = [
  { id: "overview", label: "About", labelKey: "botSettings.page.about", icon: LayoutDashboard, sections: ["overview", "identity", "slack", "visibility"] },
  { id: "soul", label: "Instructions", labelKey: "botSettings.section.instructions", icon: Sparkles, sections: ["soul"] },
  { id: "model", label: "Model", icon: Cpu, sections: ["model"] },
  { id: "skills", label: "Skills and memory", labelKey: "botSettings.page.skillsMemory", icon: BookOpen, sections: ["skills", "memory"] },
  { id: "routines", label: "Routines", icon: CalendarClock, sections: ["routines"] },
  { id: "access", label: "Access and permissions", labelKey: "botSettings.page.access", icon: ShieldCheck, sections: ["access", "permissions"] },
  { id: "voice", label: "Voice & alerts", icon: Mic, sections: ["voice"] },
  { id: "history", label: "History and usage", labelKey: "botSettings.page.history", icon: History, sections: ["history", "usage"] },
];

/** The page that holds a section. */
export function botPageOf(section: BotSettingsSection): BotSettingsPage {
  return BOT_PAGES.find((page) => page.sections.includes(section)) ?? BOT_PAGES[0]!;
}
