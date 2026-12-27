import { LEVEL_NAMES } from "@/components/model-groups/level-names";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { goesTo, groupsToShow, selectionKey } from "@/lib/model-groups";
import { nameInWords, nameModel, type NameSources } from "@/lib/model-name";
import { ApiError } from "@/lib/api";
import { useRoutingPool } from "@/state/routing-reads";
import type { Bot, Group } from "@/state/store";
import { LEVELS, type Level, type PoolResponse } from "../../../shared/routing";
import { activeRoomMembers, preferredRoomLead } from "./calendar-model";
import { BotPicker } from "./editor-pickers";
import { holdsOutside } from "../../../shared/routine-version";
import { Choice, Field, fieldClass } from "./form-parts";
import type { RoutineDraft } from "./routine-draft";

const NAMES_SHOWN = 3;

/** Which models a level means today, by their real names, or why none. */
export function levelModels(pool: PoolResponse, level: Level, sources: NameSources): string {
  const groups = groupsToShow(pool);
  const from = goesTo(groups, level);
  if (!from) return t("routines.level.none");
  if (from !== level) return t("routines.level.uses", { level: t(LEVEL_NAMES[from]) });
  const entries = new Map(pool.entries.map((entry) => [selectionKey(entry), entry]));
  const models = groups[level].flatMap((key) => entries.get(selectionKey(key)) ?? []);
  const ready = models.filter((entry) => entry.usable);
  if (!ready.length) return t(models.length && models.every((entry) => entry.whyNot === "needs-yes") ? "routines.level.needsYes" : "routines.level.none");
  const names = [...new Set(ready.map((entry) => nameInWords(nameModel(sources, entry))))];
  const shown = names.slice(0, NAMES_SHOWN).join("; ");
  return names.length > NAMES_SHOWN ? t("routines.level.more", { names: shown, count: names.length - NAMES_SHOWN }) : shown;
}

function LevelFields({ draft, bot, instances, onChange }: { draft: RoutineDraft; bot?: Bot; instances: NameSources["instances"]; onChange: (level: Level | null) => void }) {
  const { data: pool = null, error } = useRoutingPool();
  // Any other answer than this one, or none yet, says nothing about routing.
  const off = !pool && error instanceof ApiError && error.status === 409;
  const sources = { instances, pool };
  // Without model routing there are no levels to choose from, and nothing to
  // say, unless this routine has one from before.
  if (!pool && !draft.level) return null;
  const room = draft.groupId !== null;
  const rows: { level: Level | null; name: string; models: string }[] = [
    { level: null, name: room ? t("routines.level.ownRoom") : t("routines.level.own", { name: bot?.name || t("routines.who.bot") }), models: room || !bot ? "" : nameInWords(nameModel(sources, bot.modelSelection)) },
    ...LEVELS.filter((level) => pool || level === draft.level).map((level) => ({ level, name: t(LEVEL_NAMES[level]), models: pool ? levelModels(pool, level, sources) : off ? t("routines.level.off") : "" })),
  ];
  return <fieldset>
    <legend className="text-[12px] text-ink-secondary">{t("routines.level.label")}</legend>
    <div className="mt-1.5 space-y-0.5">
      {rows.map(({ level, name, models }) => <label key={level ?? "own"} className={cn("flex cursor-pointer items-baseline gap-2.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-ink hover:bg-raised/60", level === draft.level && "bg-accent/10")}>
        <input type="radio" name="routine-level" checked={level === draft.level} onChange={() => onChange(level)} className="translate-y-0.5 accent-accent" />
        <span className="min-w-0"><span className="font-medium">{name}</span>{models && <span className="ml-2 text-[11.5px] text-ink-secondary">{models}</span>}</span>
      </label>)}
    </div>
    {pool && <p className="mt-1.5 text-[11.5px] leading-relaxed text-ink-secondary">{t("routines.level.help")}</p>}
  </fieldset>;
}

export function WhoFields({ draft, bots, everyone, rooms, locked, instances, onChange, onNewBot }: {
  draft: RoutineDraft; bots: Bot[];
  /** Every bot there is: who can lead in a room. `bots` are the ones to choose from alone. */
  everyone: Bot[]; rooms: Group[]; locked: boolean; instances: NameSources["instances"];
  onChange: (patch: Partial<RoutineDraft>) => void;
  onNewBot: () => void;
}) {
  const room = rooms.find((group) => group.id === draft.groupId);
  const members = activeRoomMembers(room, everyone);
  // The results go to a conversation of the bot, so another bot starts anew.
  const chooseBot = (botId: string) => onChange({ botId, ...(botId === draft.botId ? {} : { resultsThreadId: null }) });
  const chooseRoom = (next: Group | undefined) => onChange({ groupId: next?.id ?? "", botId: preferredRoomLead(next, everyone, draft.botId)?.id ?? "" });
  const fromApp = holdsOutside(draft);
  return <div className="space-y-4">
    {fromApp && !locked && rooms.length > 0 && <p className="text-[12.5px] text-ink-secondary">{t(draft.starts.length ? "routines.start.botsOnly" : "routines.get.botsOnly")}</p>}
    {!locked && ((rooms.length > 0 && !fromApp) || draft.groupId !== null) && <Choice label={t("routines.line.who")} value={draft.groupId === null ? "bot" : "room"}
      options={[{ id: "bot", label: t("routines.who.bot") }, { id: "room", label: t("routines.who.room") }]}
      onChange={(kind) => { if (kind === "bot") onChange({ groupId: null }); else if (draft.groupId === null) chooseRoom(rooms[0]); }} />}
    {draft.groupId === null
      ? bots.length ? <BotPicker bots={bots} selected={[draft.botId]} multiple={false} locked={locked} onChange={([id]) => chooseBot(id ?? "")} /> : <div className="flex flex-wrap items-center gap-3 text-[12.5px] text-ink-secondary"><p>{t("routines.who.noBots")}</p><button type="button" onClick={onNewBot} className="rounded-lg border border-hairline/50 px-3 py-1.5 font-medium text-ink hover:bg-raised">{t("palette.action.newBot")}</button></div>
      : <>
        <Field label={t("routines.who.chooseRoom")}><select value={draft.groupId} onChange={(event) => chooseRoom(rooms.find((group) => group.id === event.target.value))} className={fieldClass}>
          {!room && <option value={draft.groupId}>{t("routines.who.nobody")}</option>}
          {rooms.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select></Field>
        {room && (members.length
          ? <div className="space-y-1.5"><div className="text-[12px] text-ink-secondary">{t("routines.who.lead")}</div><BotPicker bots={members} selected={[draft.botId]} multiple={false} onChange={([id]) => chooseBot(id ?? "")} /></div>
          : <p className="text-[12.5px] text-warning">{t("routines.who.noMembers")}</p>)}
      </>}
    <LevelFields draft={draft} bot={everyone.find((bot) => bot.id === draft.botId)} instances={instances} onChange={(level) => onChange({ level })} />
  </div>;
}
