// Which bots may use an MCP server, on the page where servers are added: a
// choice in the add form, where every bot is ticked to begin with, and the same
// list on each saved server. A bot's
// Access settings show the same thing from the bot's side; both read and
// write the bot's own list (lib/mcp-servers.ts).
import { useId, useState } from "react";

import { t } from "@/lib/i18n";
import { botHasMcpServer, withMcpServer } from "@/lib/mcp-servers";
import type { BotUpdatePatch } from "@/state/bot-patch-queue";
import type { Bot } from "@/state/store";

import { Switch } from "./SettingsPrimitives";

/** The bots a person can choose from. An archived bot is only listed on a
 * server it still has, so that it is never kept out of sight. */
const choosable = (bots: Bot[], has: (bot: Bot) => boolean = () => false) => bots.filter((bot) => !bot.hidden || has(bot));

/** Who gets a server that is being added: every bot, also those made later,
 * but for the ones a person leaves out. */
export interface BotChoice { leftOut: string[]; later: boolean }
export const EVERY_BOT: BotChoice = { leftOut: [], later: true };

/** The choice as the server takes it. A bot deleted or archived since is no
 * longer on screen, so it is not sent either. */
export function botChoiceBody(bots: Bot[], { leftOut, later }: BotChoice): { bots: "all" | string[]; newBots?: boolean } {
  const ids = choosable(bots).map((bot) => bot.id);
  const chosen = ids.filter((id) => !leftOut.includes(id));
  return later && chosen.length === ids.length ? { bots: "all" } : { bots: chosen, newBots: later };
}

/** In the add form: every bot, unless the person leaves some out. */
export function McpBotPicker({ bots, choice, disabled, onChange }: {
  bots: Bot[];
  choice: BotChoice;
  disabled?: boolean;
  onChange: (choice: BotChoice) => void;
}) {
  const titleId = useId();
  const offered = choosable(bots);
  if (!offered.length) return null;
  const { leftOut, later } = choice;
  const rows = [
    ...offered.map((bot) => ({
      key: bot.id, name: bot.name, checked: !leftOut.includes(bot.id),
      set: (on: boolean) => onChange({ later, leftOut: on ? leftOut.filter((id) => id !== bot.id) : [...leftOut, bot.id] }),
    })),
    { key: "later", name: t("mcp.bots.later"), checked: later, set: (on: boolean) => onChange({ leftOut, later: on }) },
  ];
  return (
    <div role="group" aria-labelledby={titleId} data-mcp-bot-picker className="mt-4">
      <div className="flex items-center justify-between gap-3">
        <span id={titleId} className="text-[12px] font-medium text-ink-secondary">{t("mcp.bots.title")}</span>
        {rows.some((row) => !row.checked) && (
          <button type="button" disabled={disabled} onClick={() => onChange(EVERY_BOT)} className="text-[12px] text-accent hover:underline">
            {t("mcp.bots.all")}
          </button>
        )}
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("mcp.bots.hint")}</p>
      <div className="mt-2 flex max-h-40 flex-wrap gap-2 overflow-y-auto">
        {rows.map((row) => (
          <label key={row.key} className="flex cursor-pointer items-center gap-2 rounded-lg bg-raised px-3 py-2 text-[12.5px] text-ink">
            <input type="checkbox" disabled={disabled} className="accent-accent" checked={row.checked} onChange={(event) => row.set(event.target.checked)} />
            {row.name}
          </label>
        ))}
      </div>
    </div>
  );
}

/** On a saved server: who has it, and a switch for each bot and for the ones
 * made later. A working bot waits, as on its own Access settings. */
export function McpServerBots({ bots, server, label, newBots, onPatch, onNewBots }: {
  bots: Bot[];
  /** the saved name, which is what a bot's list holds */
  server: string;
  /** the name to show, when it is not the saved one */
  label?: string;
  /** whether a bot made later starts with it */
  newBots: boolean;
  onPatch: (botId: string, patch: BotUpdatePatch) => void;
  onNewBots: (on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const has = (bot: Bot) => botHasMcpServer(bot, server);
  const holders = bots.filter(has);
  const offered = choosable(bots, has);
  const missing = offered.filter((bot) => !has(bot) && !bot.busy);
  if (!offered.length) return null;
  return (
    <div data-mcp-server-bots={server} className="mt-3 text-[12px] text-ink-secondary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words">
          {newBots && offered.every(has) ? t("mcp.bots.every")
            : holders.length ? t(newBots ? "mcp.bots.listLater" : "mcp.bots.list", { names: holders.map((bot) => bot.name).join(", ") })
              : t(newBots ? "mcp.bots.onlyLater" : "mcp.bots.none")}
        </span>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="shrink-0 rounded-lg px-2 py-1 text-accent hover:underline">
          {t(open ? "mcp.bots.done" : "mcp.bots.choose")}
        </button>
      </div>
      {open && (
        <div className="mt-2 max-h-60 divide-y divide-hairline/40 overflow-y-auto rounded-lg border border-hairline/40">
          {missing.length + (newBots ? 0 : 1) > 1 && (
            <div className="px-3 py-2">
              <button
                type="button"
                onClick={() => {
                  missing.forEach((bot) => onPatch(bot.id, { mcpServers: withMcpServer(bot.mcpServers, server, true) }));
                  if (!newBots) onNewBots(true);
                }}
                className="text-accent hover:underline"
              >
                {t("mcp.bots.all")}
              </button>
            </div>
          )}
          {offered.map((bot) => (
            <div key={bot.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] text-ink">{bot.name}</div>
                {bot.busy && <div className="text-[11.5px]">{t("botAccess.mcpBusy")}</div>}
              </div>
              <Switch
                checked={has(bot)}
                disabled={!!bot.busy}
                aria-label={t("mcp.bots.allow", { bot: bot.name, name: label ?? server })}
                onClick={() => onPatch(bot.id, { mcpServers: withMcpServer(bot.mcpServers, server, !has(bot)) })}
              />
            </div>
          ))}
          <div className="flex items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0 flex-1 text-[12.5px] text-ink">{t("mcp.bots.later")}</div>
            <Switch checked={newBots} aria-label={t("mcp.bots.allowLater", { name: label ?? server })} onClick={() => onNewBots(!newBots)} />
          </div>
        </div>
      )}
    </div>
  );
}
