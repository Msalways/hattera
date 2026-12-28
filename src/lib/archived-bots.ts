// What archiving a bot does to its routines and webhooks, as the screens tell
// it: archiving switches them off, and after restoring one button switches on
// again just those it switched off (offByArchive, set by the server).
import type { Action } from "@/state/store";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import type { WebhookTrigger } from "@/lib/webhooks";
import { routineRoutes, type RoutinePatch } from "../../shared/api/routines";
import { webhookRoutes } from "../../shared/api/webhooks";

export interface BotAutomations {
  routines: Routine[];
  webhooks: WebhookTrigger[];
}

const pick = (state: BotAutomations, botIds: readonly string[], take: (one: Routine | WebhookTrigger) => boolean): BotAutomations => {
  const of = (one: Routine | WebhookTrigger) => botIds.includes(one.botId) && take(one);
  return { routines: state.routines.filter(of), webhooks: state.webhooks.filter(of) };
};

/** What of a bot is on now: archiving it switches these off. */
export const onNow = (state: BotAutomations, botId: string): BotAutomations => pick(state, [botId], (one) => one.enabled);

/** What archiving these bots switched off, and nobody has decided about since. */
export const offByArchive = (state: BotAutomations, botIds: readonly string[]): BotAutomations => pick(state, botIds, (one) => one.offByArchive === true);

export const automationNames = ({ routines, webhooks }: BotAutomations): string[] => [...routines, ...webhooks].map(({ name }) => name);

/** Three names, and how many more. */
export const shortNames = (names: readonly string[]): string =>
  [...names.slice(0, 3), ...(names.length > 3 ? [`+${names.length - 3}`] : [])].join(", ");

/** What the notice says once bots are back: what stays off, and where it goes on. */
export function withStillOff(text: string, state: BotAutomations, botIds: readonly string[]): string {
  const names = automationNames(offByArchive(state, botIds));
  return names.length ? `${text}. ${t("sidebar.archived.stillOff", { names: shortNames(names) })}` : text;
}

/** Each by itself. What could not be is said by name. */
async function forEach({ routines, webhooks }: BotAutomations, dispatch: (action: Action) => void, routine: RoutinePatch, enabled: boolean): Promise<void> {
  const failed: string[] = [];
  const attempt = async (name: string, work: () => Promise<Action>) => {
    try { dispatch(await work()); }
    catch (cause) { failed.push(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`); }
  };
  for (const { id, name } of routines) {
    await attempt(name, async () => ({ type: "routinePatched", routine: (await request(routineRoutes.patch, { params: { id }, body: routine })).routine }));
  }
  for (const { id, name } of webhooks) {
    await attempt(name, async () => ({ type: "webhookPatched", webhook: (await request(webhookRoutes.patch, { params: { id }, body: { enabled } })).webhook }));
  }
  if (failed.length) throw new Error(failed.join("\n"));
}

export const switchOnAgain = (off: BotAutomations, dispatch: (action: Action) => void) => forEach(off, dispatch, { enabled: true, again: true }, true);

/** The person leaves them off: they are not offered again. */
export const keepOff = (off: BotAutomations, dispatch: (action: Action) => void) => forEach(off, dispatch, { enabled: false }, false);
