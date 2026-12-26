// The setup itself: one group per level of difficulty, each an ordered list
// of models from any providers side by side, then the models in no group. An
// empty level is ordinary: one slim line that says where its work goes. A row
// says the model and the program it runs in, since the same model in two
// programs is two entries. A model moves by dragging its handle, with the
// arrow keys on the handle (over a group's edge into the next), or from the
// row's menu. What is the matter with a model, if anything, is one quiet line;
// the rest is behind Details.
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Ellipsis, GripVertical } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { firstInLine, goesTo, groupsOf, placeOf, putModel, selectionKey, stepFrom, type GroupPlace, type Stacks } from "@/lib/model-groups";
import { useAskedSpot, useSettingsSpot } from "@/lib/settings-spot";
import type { InstanceInfo } from "@/state/store";
import type { LocaleKey } from "@/locales";
import { DEFAULT_LEVEL, LEVELS, type Level, type PoolEntry, type PoolKey, type PoolResponse } from "../../../shared/routing";
import { settingsSpot } from "../../../shared/app-paths";
import { InstanceProviderMark } from "../ProviderIcons";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { LevelMenu } from "./LevelChanges";
import { LEVEL_NAMES } from "./level-names";
import { LevelText } from "./LevelText";
import { identityInWords, ModelDetails } from "./ModelDetails";

/** With more rows than this there is a field to find a model. */
const FIND_ABOVE = 20;
/** A group shows this many before it folds the rest. */
const GROUP_SHOWS = 8;
/** Unplaced models show at once up to this many; more are folded. */
const UNPLACED_SHOWS = 5;
const MODEL_DRAG_TYPE = "application/x-hattera-model";

/** What Hattera itself does with a level, beside the owner's words for it. */
const levelNote = (level: Level): LocaleKey | null => (level === DEFAULT_LEVEL
  ? "settings.routing.models.level.defaultNote"
  : LEVELS.indexOf(level) > LEVELS.indexOf(DEFAULT_LEVEL) ? "settings.routing.models.level.checkedNote" : null);

/** Why a model cannot run now, in words; null when it can. */
export function whyNotNow(entry: PoolEntry): string | null {
  if (entry.whyNot === "needs-yes") return t("settings.routing.models.needsYes");
  if (entry.auth?.value === "missing") return t("settings.routing.pool.needsAuth");
  if (entry.whyNot !== "unavailable") return null;
  return entry.unavailableReason ? t("settings.routing.pool.unavailable", { reason: entry.unavailableReason }) : t("settings.routing.pool.unavailableNoReason");
}

export interface ModelRowActions {
  /** Which models a sign-in check runs on now, by selectionKey. */
  checking: ReadonlySet<string>;
  onCheck: (entry: PoolEntry) => void;
  onVendor: (entry: PoolEntry, vendor: string | null) => Promise<boolean>;
  onKeep: (entry: PoolEntry) => void;
  onRemove: (entry: PoolEntry) => void;
}

interface Row {
  key: string;
  entry: PoolEntry;
  name: string;
  account: string;
  /** Null for one in no level, and for one that stands behind a newer one. */
  place: GroupPlace | null;
}

/** A list that opens on its heading. */
function Folded({ id, title, open, onToggle, children }: { id: string; title: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section data-models-section={id}>
      <button type="button" aria-expanded={open} onClick={onToggle} className="flex items-center gap-1.5 rounded-md py-1 text-[13px] text-ink-secondary hover:text-ink">
        <ChevronDown size={14} aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", !open && "-rotate-90")} />
        {title}
      </button>
      {open && children}
    </section>
  );
}

export function ModelGroups({ pool, shown, busy, instances, nameOf, accountOf, onMove, onSplit, onEmpty, checking, onCheck, onVendor, onKeep, onRemove, onRestore, onLevelText }: {
  pool: PoolResponse;
  shown: Stacks;
  busy: boolean;
  instances: readonly InstanceInfo[];
  nameOf: (entry: PoolKey) => string;
  accountOf: (instanceId: string) => string;
  /** Put a model in a place, or in no group, and say so in these words. */
  onMove: (model: PoolKey, to: GroupPlace | null, text: string) => void;
  /** Make an older version a row of its own, where it stands. */
  onSplit: (entry: PoolEntry, level: Level) => void;
  /** Take every model out of a level. */
  onEmpty: (level: Level) => void;
  onRestore: (entry: PoolEntry) => void;
  /** The owner's words for a level; empty takes Hattera's again. */
  onLevelText: (level: Level, text: string) => Promise<boolean>;
} & ModelRowActions) {
  const base = useId();
  const root = useRef<HTMLDivElement>(null);
  const [details, setDetails] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const [editing, setEditing] = useState<Level | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  // The model last moved, or that a link asked for: never folded away.
  const [touched, setTouched] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<GroupPlace | null>(null);

  // A row that moves is drawn anew and the keyboard loses its place on it:
  // give it back once the row stands where it went.
  const focusNext = useRef<{ key: string; control: "handle" | "menu" } | null>(null);
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    const row = [...(root.current?.querySelectorAll("[data-model-row]") ?? [])].find((item) => item.getAttribute("data-model-row") === next.key);
    row?.querySelector<HTMLElement>(next.control === "menu" ? "[data-control=menu] button" : "[data-control=handle]")?.focus();
  });

  const rows = new Map<string, Row>(pool.entries.filter((entry) => entry.whyNot !== "removed").map((entry) => {
    const key = selectionKey(entry);
    return [key, { key, entry, name: nameOf(entry), account: accountOf(entry.instanceId), place: placeOf(shown, entry) }];
  }));
  const wanted = find.trim().toLowerCase();
  const matches = (row: Row) => !wanted || `${row.name} ${row.entry.model} ${row.account}`.toLowerCase().includes(wanted);
  const rowsOf = (keys: readonly PoolKey[]) => keys.flatMap((key) => rows.get(selectionKey(key)) ?? []);
  // The older versions behind each row, by its key.
  const groups = groupsOf(shown);
  const behind = new Map(LEVELS.flatMap((group) => shown[group].map(([head, ...older]) => [selectionKey(head), rowsOf(older)] as const)));
  const levelOf = new Map(LEVELS.flatMap((group) => groups[group].map((key) => [selectionKey(key), group] as const)));
  const waiting = new Set(pool.waiting.map((item) => selectionKey(item.key)));
  const loose = [...rows.values()].filter((row) => !levelOf.has(row.key));
  const notPlaced = loose.filter((row) => !waiting.has(row.key));
  const reasons = new Map((pool.draft?.notPlaced ?? []).map((item) => [selectionKey(item.key), item.why]));
  /** Why a model stands in no level: the draft's reason, else what is not
   * known about it. Not for one the owner left out. */
  const reasonFor = ({ key, entry }: Row) => (entry.placedBy === "owner" ? null
    : reasons.get(key) ?? (entry.identity && !entry.identity.known ? identityInWords(entry.identity) : null));
  const removed = pool.entries.filter((entry) => entry.whyNot === "removed");
  const usable = (key: PoolKey) => rows.get(selectionKey(key))?.entry.usable === true;
  const vendors = [...new Set(pool.entries.flatMap((entry) => (entry.vendor ? [entry.vendor] : [])))].sort((a, b) => a.localeCompare(b));

  // A Needs you item links to a model, whatever its variant: to its first row.
  const spots = new Map<string, string>();
  for (const row of [...LEVELS.flatMap((group) => rowsOf(groups[group])), ...loose]) {
    const spot = settingsSpot.poolModel(row.entry.instanceId, row.entry.model);
    if (!spots.has(spot)) spots.set(spot, row.key);
  }
  const asked = useAskedSpot();
  const askedRow = asked === null ? undefined : spots.get(asked);
  useEffect(() => {
    if (askedRow === undefined) return;
    setTouched(askedRow);
    setDetails(askedRow);
  }, [askedRow]);
  useSettingsSpot(askedRow === undefined || askedRow === touched);

  const toggle = (id: string, open: boolean) => setUnfolded((current) => {
    const next = new Set(current);
    if (open) next.add(id); else next.delete(id);
    return next;
  });

  const put = (row: Row, to: GroupPlace | null, control: "handle" | "menu" | null) => {
    const next = putModel(shown, row.entry, to);
    const place = placeOf(next, row.entry);
    if (row.place && place?.group === row.place.group && place.at === row.place.at) return;
    if (control) focusNext.current = { key: row.key, control };
    setTouched(row.key);
    onMove(row.entry, to, place
      ? t("settings.routing.models.moved", { model: row.name, place: place.at + 1, count: next[place.group].length, level: t(LEVEL_NAMES[place.group]) })
      : t("settings.routing.models.takenOut", { model: row.name }));
  };
  const atEnd = (group: Level): GroupPlace => ({ group, at: shown[group].length });

  const onHandleKey = (event: KeyboardEvent, row: Row) => {
    if (!row.place) return;
    const { group } = row.place;
    const to = event.key === "ArrowUp" ? stepFrom(shown, row.place, -1) : event.key === "ArrowDown" ? stepFrom(shown, row.place, 1)
      : event.key === "Home" ? { group, at: 0 } : event.key === "End" ? atEnd(group) : undefined;
    if (to === undefined) return;
    event.preventDefault();
    if (to) put(row, to, "handle");
  };

  const endDrag = () => { setDragging(null); setDrop(null); };
  /** Where a drop on this row goes: above it, or below its middle, after it. */
  const slotAt = (event: DragEvent<HTMLElement>, place: GroupPlace): GroupPlace => {
    const box = event.currentTarget.getBoundingClientRect();
    return { group: place.group, at: place.at + (event.clientY > box.top + box.height / 2 ? 1 : 0) };
  };
  const over = (event: DragEvent<HTMLElement>, slot: GroupPlace) => {
    if (!dragging) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    if (drop?.group !== slot.group || drop.at !== slot.at) setDrop(slot);
  };
  const dropAt = (event: DragEvent<HTMLElement>, slot: GroupPlace) => {
    const row = dragging === null ? undefined : rows.get(dragging);
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    endDrag();
    // The slot counts the moved row while it still stands above it.
    const above = row.place?.group === slot.group && row.place.at < slot.at;
    put(row, { group: slot.group, at: above ? slot.at - 1 : slot.at }, null);
  };

  const menuFor = (row: Row): SidebarMenuItem[] => {
    const { place, entry } = row;
    const level = levelOf.get(row.key);
    const up = place && stepFrom(shown, place, -1);
    const down = place && stepFrom(shown, place, 1);
    return [
      ...(place ? [
        { key: "up", label: t("settings.routing.models.moveUp"), disabled: !up, onSelect: () => up && put(row, up, "menu") },
        { key: "down", label: t("settings.routing.models.moveDown"), disabled: !down, onSelect: () => down && put(row, down, "menu") },
      ] : level ? [{ key: "own", label: t("settings.routing.models.ownRow"), onSelect: () => onSplit(entry, level) }] : []),
      ...LEVELS.filter((group) => group !== level).map((group, index) => ({
        key: `to-${group}`, label: t("settings.routing.models.moveTo", { level: t(LEVEL_NAMES[group]) }), separatorBefore: index === 0 && level !== undefined,
        onSelect: () => put(row, atEnd(group), "menu"),
      })),
      ...(level ? [{ key: "out", label: t("settings.routing.models.takeOut"), onSelect: () => put(row, null, "menu") }] : []),
      { key: "details", label: t(details === row.key ? "settings.routing.models.hideDetails" : "settings.routing.models.details"), separatorBefore: true, onSelect: () => setDetails(details === row.key ? null : row.key) },
      { key: "remove", label: t("settings.routing.pool.remove"), disabled: busy, onSelect: () => onRemove(row.entry) },
    ];
  };

  const icon = (instanceId: string) => {
    const instance = instances.find((item) => item.instanceId === instanceId);
    return instance && <InstanceProviderMark instance={instance} size={16} />;
  };

  const drawRow = (row: Row): ReactNode => {
    const { key, entry, name, account, place } = row;
    const isBehind = !place && levelOf.has(key);
    const older = behind.get(key) ?? [];
    const olderOpen = unfolded.has(`older ${key}`) || older.some((item) => item.key === touched || item.entry.modelChange || (wanted !== "" && matches(item) && !matches(row)));
    const why = whyNotNow(entry);
    const reason = place || isBehind ? null : reasonFor(row);
    const spot = settingsSpot.poolModel(entry.instanceId, entry.model);
    const line = place && drop && drop.group === place.group && dragging !== key
      ? drop.at === place.at ? "shadow-[0_-2px_var(--color-accent)]" : drop.at === place.at + 1 && drop.at === shown[place.group].length ? "shadow-[0_2px_var(--color-accent)]" : null
      : null;
    return (
      <li key={key} id={spots.get(spot) === key ? spot : undefined} data-model-row={key}
        onDragEnter={place ? (event) => over(event, slotAt(event, place)) : undefined} onDragOver={place ? (event) => over(event, slotAt(event, place)) : undefined} onDrop={place ? (event) => dropAt(event, slotAt(event, place)) : undefined}
        className={cn("data-[settings-spot]:ring-2 data-[settings-spot]:ring-accent", dragging === key && "opacity-40", line)}>
        <div className="flex items-center gap-x-1 py-0.5">
          {/* Not a button element: some browsers never start a drag on one. */}
          {!isBehind && <span role="button" tabIndex={0} data-control="handle" draggable
            aria-label={place
              ? t("settings.routing.models.handle", { model: name, account, place: place.at + 1, count: shown[place.group].length, level: t(LEVEL_NAMES[place.group]) })
              : t("settings.routing.models.handleLoose", { model: name, account })}
            title={t("settings.routing.models.handleHint")}
            onKeyDown={(event) => onHandleKey(event, row)}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData(MODEL_DRAG_TYPE, key);
              const drawn = event.currentTarget.parentElement;
              if (drawn) event.dataTransfer.setDragImage(drawn, 12, 12);
              setDragging(key);
            }}
            onDragEnd={endDrag}
            className="ui-icon-button min-h-7 w-6 shrink-0 cursor-grab px-0 active:cursor-grabbing">
            <GripVertical size={14} aria-hidden="true" />
          </span>}
          {place && <span aria-hidden="true" className="w-5 shrink-0 text-end text-[12px] tabular-nums text-ink-secondary">{place.at + 1}</span>}
          <span aria-hidden="true" className={cn("flex w-6 shrink-0 justify-center", why && "opacity-50")}>{icon(entry.instanceId)}</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 px-1">
          <div className="min-w-0 flex-1 basis-40">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span data-model-name title={entry.model} className={cn("min-w-0 text-[13px] [overflow-wrap:anywhere]", why ? "text-ink-secondary" : "text-ink")}>{name}</span>
              <span data-model-account className="min-w-0 text-[12px] text-ink-secondary [overflow-wrap:anywhere]">{account}</span>
              {entry.isNew && <span data-model-new className="shrink-0 text-[11px] font-medium text-accent-text">{t("settings.routing.models.new")}</span>}
              {older.length > 0 && (
                <button type="button" data-model-older aria-expanded={olderOpen} onClick={() => { if (olderOpen) setTouched(null); toggle(`older ${key}`, !olderOpen); }}
                  aria-label={t("settings.routing.models.olderAria", { count: older.length, model: name })}
                  className="shrink-0 rounded-sm text-[11.5px] text-ink-secondary underline decoration-dotted underline-offset-2 hover:text-ink">{t("settings.routing.models.older", { count: older.length })}</button>
              )}
            </div>
            {(why || reason || entry.shownAs.disagrees) && <div className="text-[11.5px] text-ink-secondary [overflow-wrap:anywhere]">
              {why && <span data-model-why={entry.whyNot ?? "sign-in"}>{why}. </span>}
              {reason && <span data-model-reason>{reason} </span>}
              {entry.shownAs.disagrees && <span data-model-disagrees>{t("settings.routing.models.disagrees")}</span>}
            </div>}
          </div>
          {!place && !isBehind && (
            entry.suggestedGroup
              // The other levels are in the row's menu.
              ? (
                <button type="button" data-model-suggested={entry.suggestedGroup} onClick={() => put(row, atEnd(entry.suggestedGroup!), "handle")} className="ui-button ui-button-sm">
                  {t("settings.routing.models.putSuggested", { level: t(LEVEL_NAMES[entry.suggestedGroup]) })}
                </button>
              )
              : <LevelMenu text={t("settings.routing.models.chooseLevel")} label={t("settings.routing.models.chooseLevelAria", { model: name })} except={null} onPick={(group) => put(row, atEnd(group), "handle")} />
          )}
          </div>
          <span data-control="menu" className="shrink-0">
            <SidebarPopoverMenu compact ariaLabel={t("settings.routing.models.menu", { model: name })} items={menuFor(row)} triggerClassName="block"
              renderTrigger={({ open }) => <span className={cn("ui-icon-button min-h-7 w-7 px-0 hover:bg-raised", open && "bg-raised")}><Ellipsis size={15} aria-hidden="true" /></span>} />
          </span>
        </div>
        {entry.modelChange && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2 text-[12px] text-ink sm:ps-[5.25rem]">
            <span data-pool-model-change className="[overflow-wrap:anywhere]">{t("settings.routing.pool.modelChange", { from: entry.modelChange.from, to: entry.modelChange.to })}</span>
            <button type="button" disabled={busy} onClick={() => onKeep(entry)} aria-label={t("settings.routing.models.keepAria", { model: name })}
              className="ui-button ui-button-sm">{t("settings.routing.pool.keepAfterPriceChange")}</button>
          </div>
        )}
        {details === key && (
          <ModelDetails entry={entry} name={name} vendors={vendors} busy={busy} automaticChecks={pool.authAutoCheck !== false}
            checking={checking.has(key)} onKeep={() => onKeep(entry)} onCheck={() => onCheck(entry)} onVendor={(vendor) => onVendor(entry, vendor)} />
        )}
        {older.length > 0 && olderOpen && (
          <div data-older-versions className="ms-6 border-s border-hairline/40 ps-2">
            <p className="pt-0.5 text-[11.5px] text-ink-secondary">{t("settings.routing.models.olderHint", { model: name })}</p>
            <ul>{older.map(drawRow)}</ul>
          </div>
        )}
      </li>
    );
  };

  /** Who takes a group's work when nothing in it can run; null while
   * something can. */
  const insteadOf = (group: Level): string | null => {
    if (groups[group].some(usable)) return null;
    const model = firstInLine(groups, group, usable) ?? loose.find((row) => row.entry.usable)?.entry;
    return model ? t("settings.routing.models.blocked", { model: nameOf(model), account: accountOf(model.instanceId) }) : t("settings.routing.models.nobodyTakes");
  };

  const drawGroup = (group: Level) => {
    const drops = {
      onDragEnter: (event: DragEvent<HTMLElement>) => over(event, atEnd(group)),
      onDragOver: (event: DragEvent<HTMLElement>) => over(event, atEnd(group)),
      onDrop: (event: DragEvent<HTMLElement>) => dropAt(event, atEnd(group)),
    };
    const lit = dragging && drop?.group === group && "ring-1 ring-accent";
    const all = rowsOf(shown[group].map(([head]) => head));
    const heading = <h4 id={`${base}-${group}`} className={cn("shrink-0", all.length ? "text-[14px] font-medium text-ink" : "text-[13px] text-ink-secondary")}>{t(LEVEL_NAMES[group])}</h4>;
    if (!all.length) {
      const other = goesTo(groups, group);
      return (
        <section key={group} data-model-group={group} data-level-empty aria-labelledby={`${base}-${group}`} {...drops}
          className={cn("flex items-baseline gap-2 rounded-lg px-3 py-0.5", lit)}>
          {heading}
          <p data-level-goes-to={other ?? ""} className="min-w-0 text-[12px] text-ink-secondary">
            {other ? t("settings.routing.models.level.goesTo", { level: t(LEVEL_NAMES[other]) }) : t("settings.routing.models.level.goesToOwn")}
          </p>
        </section>
      );
    }
    const found = all.filter((row) => matches(row) || behind.get(row.key)?.some(matches));
    const folds = !wanted && !unfolded.has(group) && all.length > GROUP_SHOWS + 1;
    const visible = folds ? found.filter((row) => row.place!.at < GROUP_SHOWS || row.key === touched || row.entry.modelChange || behind.get(row.key)?.some((item) => item.key === touched)) : found;
    const hidden = found.length - visible.length;
    const members = rowsOf(groups[group]);
    const accounts = [...new Set(members.map((row) => row.entry.instanceId))];
    const instead = insteadOf(group);
    const note = levelNote(group);
    return (
      <section key={group} data-model-group={group} aria-labelledby={`${base}-${group}`} {...drops} className={cn("rounded-lg bg-inset px-3 py-2", lit)}>
        <div className="flex items-center gap-x-3">
          {heading}
          <ul aria-label={t("settings.routing.models.providers", { level: t(LEVEL_NAMES[group]) })} data-group-providers className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {accounts.map((instanceId) => {
              const works = members.some((row) => row.entry.instanceId === instanceId && row.entry.usable);
              return (
                <li key={instanceId} data-group-provider={instanceId} data-works={works} title={works ? accountOf(instanceId) : `${accountOf(instanceId)}: ${t("settings.routing.pool.unavailableNoReason")}`} className={cn("flex items-center", !works && "opacity-40 grayscale")}>
                  <span aria-hidden="true" className="shrink-0">{icon(instanceId)}</span>
                  <span className="sr-only">{works ? accountOf(instanceId) : `${accountOf(instanceId)}: ${t("settings.routing.pool.unavailableNoReason")}`}</span>
                </li>
              );
            })}
          </ul>
          <span data-level-menu className="shrink-0">
            <SidebarPopoverMenu compact ariaLabel={t("settings.routing.models.level.menu", { level: t(LEVEL_NAMES[group]) })} triggerClassName="block"
              items={[
                { key: "edit", label: t("settings.routing.models.level.edit"), onSelect: () => setEditing(group) },
                { key: "empty", label: t("settings.routing.models.level.empty"), onSelect: () => onEmpty(group) },
              ]}
              renderTrigger={({ open }) => <span className={cn("ui-icon-button min-h-7 w-7 px-0 hover:bg-raised", open && "bg-raised")}><Ellipsis size={15} aria-hidden="true" /></span>} />
          </span>
        </div>
        <LevelText level={t(LEVEL_NAMES[group])} text={pool.levelText[group]} note={note && t(note)} busy={busy} editing={editing === group} onSave={(text) => onLevelText(group, text)} onClose={() => setEditing(null)} />
        {instead && <p data-group-instead className="mt-1 text-[12px] text-ink">{instead}</p>}
        {visible.length > 0 && <ol className="mt-1 divide-y divide-hairline/30">{visible.map(drawRow)}</ol>}
        {hidden > 0 && (
          <button type="button" data-group-more onClick={() => toggle(group, true)} className="mt-1 rounded-md py-1 text-[12px] text-ink-secondary hover:text-ink">
            {t("settings.routing.models.showMore", { count: hidden })}
          </button>
        )}
      </section>
    );
  };

  const drawLoose = (id: string, title: LocaleKey, hint: LocaleKey, all: Row[], opensAlone: boolean) => {
    const found = all.filter(matches);
    if (!found.length) return null;
    const open = wanted !== "" || (opensAlone ? !unfolded.has(`${id}-closed`) : unfolded.has(id)) || all.some((row) => row.key === touched);
    const flip = () => {
      if (touched !== null && all.some((row) => row.key === touched)) setTouched(null);
      if (opensAlone) toggle(`${id}-closed`, open); else toggle(id, !open);
    };
    return (
      <Folded id={id} title={t(title, { count: all.length })} open={open} onToggle={flip}>
        <p className="text-[12px] leading-relaxed text-ink-secondary">{t(hint)}</p>
        <ul className="mt-1 divide-y divide-hairline/30">{found.map(drawRow)}</ul>
      </Folded>
    );
  };

  return (
    <div ref={root} className="space-y-3">
      {(LEVELS.reduce((sum, group) => sum + shown[group].length, 0) + loose.length > FIND_ABOVE || wanted) && (
        <input type="search" value={find} onChange={(event) => setFind(event.target.value)} aria-label={t("settings.routing.models.find")} placeholder={t("settings.routing.models.find")}
          className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 text-[13px] text-ink focus:border-accent" />
      )}
      {wanted && ![...rows.values()].some(matches) && <p className="text-[12px] text-ink-secondary">{t("settings.routing.models.findNone")}</p>}
      {rows.size > 0 && (
        <div className="space-y-2">
          <p data-models-how className="text-[12px] leading-relaxed text-ink-secondary">{t(pool.groupsBy === "owner" ? "settings.routing.models.how" : "settings.routing.models.howDraft")}</p>
          {LEVELS.map(drawGroup)}
        </div>
      )}
      {drawLoose("not-placed", "settings.routing.models.notPlacedTitle", "settings.routing.models.notPlacedHint", notPlaced, notPlaced.length <= UNPLACED_SHOWS)}
      {removed.length > 0 && (
        <Folded id="removed" title={t("settings.routing.models.removed", { count: removed.length })} open={unfolded.has("removed")} onToggle={() => toggle("removed", !unfolded.has("removed"))}>
          <ul className="mt-1 divide-y divide-hairline/30">
            {removed.map((entry) => (
              <li key={selectionKey(entry)} data-model-removed={selectionKey(entry)} className="flex items-center gap-2 py-1.5">
                <span aria-hidden="true" className="flex w-6 shrink-0 justify-center opacity-50">{icon(entry.instanceId)}</span>
                <span className="min-w-0 flex-1 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">{nameOf(entry)} · {accountOf(entry.instanceId)}</span>
                <button type="button" disabled={busy} onClick={() => onRestore(entry)} aria-label={t("settings.routing.models.restoreAria", { model: nameOf(entry) })}
                  className="ui-button ui-button-sm shrink-0">{t("settings.routing.pool.restore")}</button>
              </li>
            ))}
          </ul>
        </Folded>
      )}
    </div>
  );
}
