// Settings, Permissions and safety: every bot's always allowed things in one
// place (ui-plan 3.9, "always allowed commands"), as each bot's Access page
// and a chat's Details show them: tools the bot no longer asks about by
// default (`bot.alwaysAllow`), tools one conversation allows beyond that
// ("Always allow" on a card writes the conversation's own list), the lasting
// yeses given on a tool's card (server/kept-answers.ts), and exact commands
// saved for one engine and folder (the command allowlist). Only
// removing is offered here; nothing can be widened from this page. Owner or
// admin only, as the command routes are.
import { useCallback, useEffect, useState } from "react";
import { useBots } from "@/state/resources";
import { api } from "@/state/store";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { coversText, lastsText } from "@/lib/reach";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { botRoutes } from "../../shared/api/bots";
import type { KeptAnswersResponse, KeptAnswerView } from "../../shared/api/kept-answers";
import type { AllCommandAllowlistResponse, BotCommandAllowlistRule, CommandAllowlistResponse } from "../../shared/command-allowlist";
import type { WireBot } from "../../shared/wire";
import { Card } from "./SettingsPrimitives";

export interface AllowedThread {
  threadId: string;
  title: string;
  /** The conversation's own list, whole: a removal sends it less one key. */
  list: string[];
  /** What it allows beyond the bot's default: what this page shows. */
  extra: string[];
}

export interface AllowedBot {
  id: string;
  name: string;
  tools: string[];
  threads: AllowedThread[];
  commands: BotCommandAllowlistRule[];
  /** Lasting yeses given on a tool's card, newest first. */
  answers: KeptAnswerView[];
}

interface BotLike {
  id: string;
  name: string;
  alwaysAllow?: string[];
  tasks?: ReadonlyArray<{ threadId: string; title: string; alwaysAllow?: string[] }>;
}

/** One entry per bot that has anything always allowed, in the bots' order;
 * a rule of a bot that no longer exists is left out. A conversation is listed
 * only for what it allows beyond its bot's default. */
export function allowedByBot(bots: readonly BotLike[], rules: readonly BotCommandAllowlistRule[], answers: readonly KeptAnswerView[] = []): AllowedBot[] {
  return bots.flatMap((bot) => {
    const tools = bot.alwaysAllow ?? [];
    const threads = (bot.tasks ?? []).flatMap((task) => {
      if (!task.alwaysAllow) return [];
      const extra = task.alwaysAllow.filter((key) => !tools.includes(key));
      return extra.length ? [{ threadId: task.threadId, title: task.title, list: task.alwaysAllow, extra }] : [];
    });
    const commands = rules.filter((rule) => rule.botId === bot.id);
    const kept = answers.filter((answer) => answer.botId === bot.id).sort((a, b) => b.givenAt - a.givenAt);
    return tools.length || threads.length || commands.length || kept.length
      ? [{ id: bot.id, name: bot.name, tools, threads, commands, answers: kept }] : [];
  });
}

const REMOVE = "shrink-0 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-50";

export function AlwaysAllowedList({ entries, readable, agentsMayKeep = false, answersReadable = true, busy, onRemoveTool, onRemoveThreadTool, onRemoveCommand, onRemoveAnswer }: {
  entries: AllowedBot[];
  readable: boolean;
  /** Agents in use may hold permissions this list does not know. */
  agentsMayKeep?: boolean;
  /** False when what agents keep, or the lasting answers, could not be read. */
  answersReadable?: boolean;
  busy: boolean;
  onRemoveTool: (botId: string, key: string) => void;
  onRemoveThreadTool: (botId: string, thread: AllowedThread, key: string) => void;
  onRemoveCommand: (botId: string, ruleId: string) => void;
  onRemoveAnswer: (id: string) => void;
}) {
  return (
    <>
      {!readable && <p role="alert" className="mb-2 text-[12px] text-danger">{t("settings.alwaysAllowed.unreadable")}</p>}
      {!answersReadable && <p role="alert" className="mb-2 text-[12px] text-danger">{t("settings.alwaysAllowed.answersUnreadable")}</p>}
      {agentsMayKeep && <p data-always-allowed-agents className="mb-2 text-[12px] text-ink-secondary">{t("settings.alwaysAllowed.agentsMayKeep")}</p>}
      {entries.length === 0
        ? (agentsMayKeep || !answersReadable || !readable) ? null : <p data-always-allowed-empty className="rounded-lg bg-inset px-3 py-2 text-[12px] text-ink-secondary">{t("settings.alwaysAllowed.none")}</p>
        : (
          <ul className="space-y-3">
            {entries.map((entry) => (
              <li key={entry.id} data-always-allowed-bot={entry.id}>
                <div className="text-[13px] font-medium text-ink">{entry.name}</div>
                <ul className="mt-1 divide-y divide-hairline/40 overflow-hidden rounded-lg border border-hairline/40">
                  {entry.tools.map((key) => (
                    <li key={`tool:${key}`} data-always-allowed-tool className="flex items-center gap-3 px-3 py-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-ink" title={key}>{key}</span>
                      <button type="button" className={REMOVE} disabled={busy} aria-label={t("settings.alwaysAllowed.removeTool", { name: entry.name, key })}
                        onClick={() => onRemoveTool(entry.id, key)}>
                        {t("settings.alwaysAllowed.remove")}
                      </button>
                    </li>
                  ))}
                  {entry.threads.flatMap((thread) => thread.extra.map((key) => (
                    <li key={`thread:${thread.threadId}:${key}`} data-always-allowed-thread={thread.threadId} className="flex items-center gap-3 px-3 py-2">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-[12.5px] text-ink" title={key}>{key}</span>
                        <span className="block truncate text-[11.5px] text-ink-secondary">{t("settings.alwaysAllowed.inThread", { title: thread.title })}</span>
                      </span>
                      <button type="button" className={REMOVE} disabled={busy} aria-label={t("settings.alwaysAllowed.removeThreadTool", { key, title: thread.title })}
                        onClick={() => onRemoveThreadTool(entry.id, thread, key)}>
                        {t("settings.alwaysAllowed.remove")}
                      </button>
                    </li>
                  )))}
                  {entry.answers.map((answer) => {
                    const words = t("approval.lasting.choice", { covers: coversText(answer.covers), lasts: lastsText(answer.lasts) });
                    const title = answer.conversation ?? t("settings.alwaysAllowed.goneConversation");
                    return (
                      <li key={`answer:${answer.id}`} data-always-allowed-answer={answer.heldBy} className="flex items-center gap-3 px-3 py-2">
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-[12.5px] text-ink">{words}</span>
                          <span className="block truncate font-mono text-[11.5px] text-ink-secondary" title={answer.summary}>{answer.tool}: {answer.summary}</span>
                          <span className="block text-[11.5px] text-ink-secondary">
                            {t("settings.alwaysAllowed.answerGiven", { title, when: new Date(answer.givenAt).toLocaleString() })}
                          </span>
                          {answer.heldBy === "agent" && <span className="block text-[11.5px] text-warning">{t("settings.alwaysAllowed.heldByAgent")}</span>}
                          {!answer.applies && <span className="block text-[11.5px] text-warning">{t("settings.alwaysAllowed.noLongerApplies")}</span>}
                        </span>
                        {answer.heldBy === "hattera" && (
                          <button type="button" className={REMOVE} disabled={busy} aria-label={t("settings.alwaysAllowed.removeAnswer", { words, name: entry.name, title })}
                            onClick={() => onRemoveAnswer(answer.id)}>
                            {t("settings.alwaysAllowed.remove")}
                          </button>
                        )}
                      </li>
                    );
                  })}
                  {entry.commands.map((rule) => (
                    <li key={`command:${rule.id}`} data-always-allowed-command className="flex items-center gap-3 px-3 py-2">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-[12.5px] text-ink" title={rule.command}>{rule.command}</span>
                        <span className="block truncate text-[11.5px] text-ink-secondary" title={rule.cwd}>{t("settings.alwaysAllowed.commandIn", { cwd: rule.cwd })}</span>
                        {rule.alwaysAsks && <span className="block text-[11.5px] text-warning">{t("settings.alwaysAllowed.commandAsks")}</span>}
                      </span>
                      <button type="button" className={REMOVE} disabled={busy} aria-label={t("settings.alwaysAllowed.removeCommand", { name: entry.name, command: rule.command })}
                        onClick={() => onRemoveCommand(entry.id, rule.id)}>
                        {t("settings.alwaysAllowed.remove")}
                      </button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
    </>
  );
}

export function AlwaysAllowedSettings() {
  const allowed = useOwnerOrAdmin();
  const bots = useBots();
  const [rules, setRules] = useState<AllCommandAllowlistResponse>({ rules: [], readable: true });
  const [kept, setKept] = useState<KeptAnswersResponse>({ answers: [], readable: true, agentsMayKeep: false });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    // each on its own: one failing must not hide what the other lists
    const failed = (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause));
    await Promise.all([
      api<AllCommandAllowlistResponse>("/api/command-allowlist").then(setRules, (cause) => { setRules((now) => ({ ...now, readable: false })); failed(cause); }),
      api<KeptAnswersResponse>("/api/kept-answers").then(setKept, (cause) => { setKept((now) => ({ ...now, readable: false })); failed(cause); }),
    ]);
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);
  if (!allowed) return null;

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  // The bot PATCH narrows its list; the server's bot frame updates the store.
  const removeTool = (botId: string, key: string) => {
    const bot = bots.find((entry) => entry.id === botId);
    if (!bot) return;
    void run(() => request(botRoutes.patch, {
      params: { botId }, body: { alwaysAllow: (bot.alwaysAllow ?? []).filter((entry) => entry !== key) },
    }));
  };
  // The thread PATCH only narrows (server/always-allow.ts).
  const removeThreadTool = (botId: string, thread: AllowedThread, key: string) => void run(() =>
    api<{ bot: WireBot }>(`/api/bots/${encodeURIComponent(botId)}/tasks/${encodeURIComponent(thread.threadId)}`, {
      method: "PATCH", body: JSON.stringify({ alwaysAllow: thread.list.filter((entry) => entry !== key) }),
    }));
  const removeCommand = (botId: string, ruleId: string) => void run(async () => {
    await api<CommandAllowlistResponse>(`/api/bots/${encodeURIComponent(botId)}/command-allowlist/${encodeURIComponent(ruleId)}`, { method: "DELETE" });
    await load();
  });
  const removeAnswer = (id: string) => void run(async () => {
    setKept(await api<KeptAnswersResponse>(`/api/kept-answers/${encodeURIComponent(id)}`, { method: "DELETE" }));
  });
  return (
    <Card title={t("settings.alwaysAllowed.title")} subtitle={t("settings.alwaysAllowed.subtitle")}>
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      {loaded && <AlwaysAllowedList entries={allowedByBot(bots, rules.rules, kept.answers)} readable={rules.readable} busy={busy}
        agentsMayKeep={kept.agentsMayKeep} answersReadable={kept.readable}
        onRemoveTool={removeTool} onRemoveThreadTool={removeThreadTool} onRemoveCommand={removeCommand} onRemoveAnswer={removeAnswer} />}
    </Card>
  );
}
