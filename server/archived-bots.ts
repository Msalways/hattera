// Archiving a bot, whichever way: its routines and webhooks are switched off
// and marked, so that after restoring it one button switches on again just
// those. What comes in while it is archived is not caught up on.
import type { RoutineManager } from "./routines.ts";
import type { WebhookManager } from "./webhooks.ts";

export interface ArchivedStillOn {
  botId: string;
  name: string;
  /** The names of its routines and webhooks that are on. */
  on: string[];
}

export function createBotArchiving(deps: {
  bots(): ReadonlyArray<{ id: string; name: string; hidden?: boolean }>;
  routines(): Pick<RoutineManager, "listRoutines" | "disableForBot"> | null;
  webhooks(): Pick<WebhookManager, "list" | "disableForBot">;
  /** Takes the archiving back: it was not possible to switch everything off. */
  restore(botId: string): void;
}) {
  /** Switches off what the bot has on and stops its runs. Returns the names. */
  const switchOff = (botId: string): string[] =>
    [...(deps.routines()?.disableForBot(botId, "archived") ?? []), ...deps.webhooks().disableForBot(botId, "archived")];
  /** Archived bots that have something on: those archived before archiving
   * switched anything off. Null while the routines are not read yet. */
  const stillOn = (): ArchivedStillOn[] | null => {
    const routines = deps.routines();
    if (!routines) return null;
    const archived = deps.bots().filter((bot) => bot.hidden);
    if (!archived.length) return [];
    const on = [...routines.listRoutines(), ...deps.webhooks().list()].filter((one) => one.enabled);
    return archived.flatMap(({ id, name }) => {
      const names = on.filter((one) => one.botId === id).map((one) => one.name);
      return names.length ? [{ botId: id, name, on: names }] : [];
    });
  };
  return {
    /** For a bot that was just archived. If it cannot be saved, the bot is not
     * archived either: archived with something still on, nobody would see it. */
    archived(botId: string): string[] {
      try { return switchOff(botId); } catch (error) { deps.restore(botId); throw error; }
    },
    stillOn,
    /** The person's one button for those. */
    switchOffAll(may: (botId: string) => boolean = () => true): void {
      for (const { botId } of stillOn() ?? []) if (may(botId)) switchOff(botId);
    },
  };
}
