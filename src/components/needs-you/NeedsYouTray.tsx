// The Needs you row and tray (UI-22, plan 3.3 and 3.11): everything only the
// owner can do now, from the server's needs-you list (UI-07), opened from a
// row near the top of the sidebar whose badge counts the blocking items.
//
// Each item has a kind chip, the bot, the time, one main button and Later (or
// Dismiss, for an item that only informs). An approval's Allow once and Deny
// send the same answer as the card in its thread (decideRequest through the
// card's request), so answering in either place settles both: the thread's
// card by its message patch, the tray's item by its needs_you.changed frame.
// A question or a room discussion is answered on its own card, so Answer
// opens its place. A failed routine runs again. A run's result has Open result
// (its conversation, else the run in Model routing); a high-risk result
// whose review ended blocked or unreviewed has Accept instead, with the
// owner's reason (assurance routing D5), and its line opens the run. A
// setup or workspace notice opens its spot in Settings.
//
// Keyboard: the row toggles the tray; opening it focuses the first item's
// main button; Up and Down move between items; Escape closes it and returns
// focus to the row. When an answered item leaves, focus goes to the item
// that took its place. On a narrow window the tray is a full-screen sheet.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, Inbox, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { shortNames } from "@/lib/archived-bots";
import { t } from "@/lib/i18n";
import { openAppLink } from "@/lib/app-link";
import { request } from "@/lib/api";
import { popoverClosesOnKey, popoverClosesOnPointer } from "@/hooks/use-popover-dismiss";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";
import { useNeedsYou, useSetNeedsYouRead } from "@/state/resources";
import { useWorkMode } from "@/lib/work-mode";
import { withModelNames } from "@/lib/model-name";
import { useModelNames } from "@/state/model-names";
import type { NeedsYouItem, NeedsYouRead } from "../../../shared/api/needs-you";
import { routineRoutes } from "../../../shared/api/routines";
import { routingRoutes } from "../../../shared/api/routing";
import { threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { HELD_FOR_CHECKS, detailIsCommand, isArchiveItem, isCheckItem, isReviewItem, itemLine, kindChip, kindTone, mainAction, reviewerLines, trayGroups, type MainAction } from "./needs-you-items";

/** Go to an item's place: a conversation, the routines calendar, or a spot
 * in Settings (a link ending in `#spot`). */
export function openNeedsYouLink(link: string): void {
  openAppLink(link);
}

const MAIN_LABEL: Record<MainAction["kind"], Parameters<typeof t>[0]> = {
  decide: "needsYou.action.allow",
  runAgain: "needsYou.action.runAgain",
  answer: "needsYou.action.answer",
  settings: "needsYou.action.settings",
  openResult: "needsYou.action.openResult",
  acceptReview: "needsYou.action.accept",
  switchOffArchived: "needsYou.action.switchOff",
  open: "needsYou.action.open",
};

/** Proposed check commands an item lists; the rest are counted. */
const COMMANDS_SHOWN = 5;

const MODE_LABEL = { personal: "needsYou.mode.personal", code: "needsYou.mode.code" } as const;

const OPEN_EVENT = "hattera:open-needs-you";

/** Open the tray from elsewhere (the command palette). */
export function openNeedsYouTray(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

/** The badge count, for the row and anything else that shows it. */
export function useNeedsYouCount(): number {
  return trayGroups(useNeedsYou()).count;
}

/** The row near the top of the sidebar, and the tray it opens. `icon` is the
 * avatar rail's form: the icon and badge only. */
export function NeedsYouRow({ icon = false }: { icon?: boolean }) {
  const items = useNeedsYou();
  const groups = useMemo(() => trayGroups(items), [items]);
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLButtonElement>(null);
  const trayId = useId();
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) rowRef.current?.focus();
  }, []);
  // One tray: the sidebar mounts one row, so the first listener opens it.
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);
  const label = groups.count ? t("needsYou.rowAria", { count: groups.count }) : t("needsYou.rowAriaNone");
  const badge = groups.count > 0 && (
    <span data-needs-you-count="" aria-hidden="true"
      className={cn("flex min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[10.5px] font-semibold leading-[18px] text-accent-ink tabular-nums",
        icon && "absolute -right-0.5 -top-0.5")}>
      {groups.count > 99 ? "99+" : groups.count}
    </span>
  );
  return (
    <>
      <div className={icon ? "flex justify-center" : "px-2 pb-2"}>
        <button
          ref={rowRef}
          type="button"
          data-needs-you-row=""
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? trayId : undefined}
          aria-label={label}
          title={icon ? label : undefined}
          onClick={() => setOpen((value) => !value)}
          className={cn(
            "relative flex items-center text-ink hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
            icon ? "size-[46px] justify-center rounded-xl text-ink-secondary hover:text-ink" : "w-full gap-2 rounded-md px-2 py-1.5 text-left text-[13px]",
            open && "bg-raised",
          )}
        >
          <Inbox size={icon ? 20 : 15} aria-hidden="true" className={icon ? undefined : "shrink-0 text-ink-secondary"} />
          {!icon && <span className="min-w-0 flex-1 truncate">{t("needsYou.title")}</span>}
          {badge}
        </button>
      </div>
      {open && <NeedsYouTray id={trayId} anchor={rowRef} items={items} onClose={close} />}
    </>
  );
}

function NeedsYouTray({ id, anchor, items, onClose }: {
  id: string;
  anchor: React.RefObject<HTMLButtonElement | null>;
  items: readonly NeedsYouItem[] | null;
  onClose: (refocus: boolean) => void;
}) {
  const { dispatch } = useStoreActions();
  const { words } = useModelNames();
  const setRead = useSetNeedsYouRead();
  const workMode = useWorkMode();
  const groups = useMemo(() => trayGroups(items, workMode), [items, workMode]);
  const botNames = useAppSelector((state) => Object.fromEntries(state.bots.map((bot) => [bot.id, bot.name])), shallowEqual);
  const working = useAppSelector((state) => Object.values(state.presence).filter((presence) => presence.state === "working").length);
  const now = useRelativeNow();
  const trayRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [laterOpen, setLaterOpen] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  /** The owner's reason per review being accepted, as typed. */
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  /** The blocking items shown as New while the tray was open: seen on close. */
  const shownNew = useRef(new Set<string>());
  /** Where focus was when an item left, to give it to the one that took its place. */
  const lastIndex = useRef(0);

  const fail = useCallback((cause: unknown) => {
    setError(t("needsYou.failed", { reason: cause instanceof Error ? cause.message : String(cause) }));
  }, []);
  const markBusy = (itemId: string, on: boolean) => setBusy((current) => {
    const next = new Set(current);
    if (on) next.add(itemId);
    else next.delete(itemId);
    return next;
  });
  const saveRead = useCallback(async (ids: string[], read: NeedsYouRead) => {
    setError("");
    try {
      await setRead(ids, read);
    } catch (cause) {
      fail(cause);
    }
  }, [fail, setRead]);

  // Seen on close: what the owner looked at is no longer New.
  useEffect(() => () => {
    const ids = [...shownNew.current];
    if (ids.length) void setRead(ids, "seen").catch(() => { /* a New mark that stays is harmless */ });
  }, [setRead]);
  for (const item of [...groups.open, ...(otherOpen ? groups.other : [])]) if (item.blocking && item.read === "new") shownNew.current.add(item.id);

  // Beside the sidebar from md up, level with the row; a sheet below.
  useLayoutEffect(() => {
    const measure = () => {
      const row = anchor.current?.getBoundingClientRect();
      const sidebar = anchor.current?.closest("[data-sidebar]")?.getBoundingClientRect();
      setPlace(row && sidebar && window.innerWidth >= 768 ? { left: sidebar.right + 8, top: Math.max(8, row.top) } : null);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [anchor]);

  const mains = () => [...(trayRef.current?.querySelectorAll<HTMLElement>("[data-needs-you-main]") ?? [])];
  const focusFirst = () => (mains()[0] ?? trayRef.current?.querySelector<HTMLElement>("[data-needs-you-close]"))?.focus();
  useEffect(() => {
    focusFirst();
    // Only on open.
  }, []);

  // An item that left took focus with it: give it to the one in its place.
  useEffect(() => {
    const tray = trayRef.current;
    if (!tray || tray.contains(document.activeElement)) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    const list = mains();
    (list[Math.min(lastIndex.current, list.length - 1)] ?? tray.querySelector<HTMLElement>("[data-needs-you-close]"))?.focus();
  }, [items]);

  // Escape and a press outside close it; the row toggles it itself.
  useEffect(() => {
    const root = { contains: (target: unknown) => Boolean(target instanceof Node && (trayRef.current?.contains(target) || anchor.current?.contains(target))) };
    const onKey = (event: KeyboardEvent) => {
      if (!popoverClosesOnKey(event)) return;
      if (!trayRef.current?.contains(document.activeElement) && document.activeElement !== anchor.current) return;
      event.preventDefault();
      onClose(true);
    };
    const onDown = (event: PointerEvent) => {
      if (popoverClosesOnPointer(event.target, root)) onClose(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [anchor, onClose]);

  const onListKey = (event: ReactKeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...(trayRef.current?.querySelectorAll<HTMLElement>("[data-needs-you-item]") ?? [])];
    const at = rows.findIndex((row) => row.contains(document.activeElement));
    if (at < 0) return;
    event.preventDefault();
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))];
    (next?.querySelector<HTMLElement>("[data-needs-you-main]") ?? next?.querySelector<HTMLElement>("button"))?.focus();
  };

  const go = (item: NeedsYouItem) => {
    // Seen, the archived bots' item would leave with its button.
    if (item.read === "new" && !isArchiveItem(item)) void saveRead([item.id], "seen");
    onClose(false);
    openNeedsYouLink(item.link);
  };

  const decide = (item: NeedsYouItem, threadId: string, requestId: string, behavior: "allow" | "deny") => {
    setError("");
    markBusy(item.id, true);
    dispatch({
      type: "decideRequest",
      threadId,
      requestId,
      behavior,
      message: behavior === "deny" ? "Denied by the user." : undefined,
      onError: (message) => {
        markBusy(item.id, false);
        fail(message);
      },
    });
  };

  /** The owner accepts a high-risk review (D5), or work that waits for a
   * reviewer nobody can be; the item stops waiting by
   * its needs_you.changed frame. */
  const acceptReview = async (item: NeedsYouItem, runId: string) => {
    const reason = (reasons[item.id] ?? "").trim();
    if (!reason) return;
    setError("");
    markBusy(item.id, true);
    try {
      await request(routingRoutes.acceptReview, { params: { runId }, body: { reason } });
    } catch (cause) {
      fail(cause);
    } finally {
      markBusy(item.id, false);
    }
  };

  /** The owner binds one bot to the waiting role, add-only (reviewer
   * lookup 4.3); the waiting reviews start, and the item leaves by its
   * needs_you.changed frame. */
  const bind = async (item: NeedsYouItem, roleId: string, botId: string) => {
    setError("");
    markBusy(item.id, true);
    try {
      await request(routingRoutes.bindRoleBot, { params: { roleId }, body: { botId } });
    } catch (cause) {
      fail(cause);
    } finally {
      markBusy(item.id, false);
    }
  };

  /** Archived before archiving switched anything off: now it is. The item
   * leaves by its needs_you.changed frame. */
  const switchOffArchived = async (item: NeedsYouItem) => {
    setError("");
    markBusy(item.id, true);
    try {
      await request(routineRoutes.switchOffArchived);
    } catch (cause) {
      fail(cause);
    } finally {
      markBusy(item.id, false);
    }
  };

  const act = (item: NeedsYouItem, index: number) => {
    lastIndex.current = index;
    const action = mainAction(item);
    switch (action.kind) {
      case "decide":
        return decide(item, action.threadId, action.requestId, "allow");
      case "runAgain":
        setError("");
        markBusy(item.id, true);
        return dispatch({
          type: "runRoutine",
          routineId: action.routineId,
          // The new run answers the failed one: acknowledged, it leaves.
          onStarted: () => dispatch({ type: "markRoutineRunSeen", runId: action.runId }),
          onError: (cause) => fail(cause),
          onSettled: () => markBusy(item.id, false),
        });
      case "settings":
        onClose(false);
        return openNeedsYouLink(item.link);
      case "switchOffArchived":
        return void switchOffArchived(item);
      case "acceptReview":
        return void acceptReview(item, action.runId);
      case "answer":
      case "openResult":
      case "open":
        return go(item);
    }
  };

  // Buttons reach a 44px touch height on a phone (plan 3.11).
  const row = (item: NeedsYouItem, index: number, later: boolean) => {
    const action = mainAction(item);
    const bot = item.botId ? botNames[item.botId] ?? "" : "";
    const tone = kindTone(item);
    const pending = busy.has(item.id);
    const quiet = "rounded-full px-2.5 py-1 max-md:min-h-11 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50";
    return (
      <li key={item.id} data-needs-you-item={item.kind} data-read={item.read}
        className="group rounded-lg px-3 py-2.5 hover:bg-raised/50 focus-within:bg-raised/50">
        <div className="flex items-center gap-1.5 text-[11.5px] text-ink-secondary">
          <span data-needs-you-chip="" className={cn("rounded px-1.5 py-px font-medium",
            tone === "failed" ? "bg-inset text-danger" : tone === "ask" ? "bg-inset text-accent-text" : "bg-inset text-ink-secondary")}>
            {kindChip(item)}
          </span>
          {item.mode !== "both" && (
            <span data-needs-you-mode={item.mode} className="rounded border border-hairline/50 px-1.5 py-px">{t(MODE_LABEL[item.mode])}</span>
          )}
          <span className="min-w-0 flex-1 truncate">{bot}</span>
          <span className="shrink-0 tabular-nums">{threadUpdatedLabel(item.createdAt, now)}</span>
          {item.read === "new" && <span className="size-1.5 shrink-0 rounded-full bg-accent" role="img" aria-label={t("needsYou.new")} />}
        </div>
        <button type="button" onClick={() => go(item)} title={t("needsYou.action.open")}
          className="mt-1 block w-full rounded text-left text-[13px] leading-snug text-ink hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
          {itemLine(item, bot)}
        </button>
        {item.text && (
          <p className={cn("mt-1 line-clamp-3 break-words text-[12px] text-ink-secondary", detailIsCommand(item) && "rounded bg-inset px-1.5 py-1 font-mono text-[11.5px] text-ink")}>
            {withModelNames(item.text, item.models, words)}
          </p>
        )}
        {isArchiveItem(item) && (
          <ul data-needs-you-archived="" className="mt-1 flex flex-col gap-0.5 text-[12px] text-ink-secondary">
            {item.archived.bots.map(({ name, on }, at) => <li key={at}>{`${name}: ${shortNames(on)}`}</li>)}
          </ul>
        )}
        {isCheckItem(item) && item.checks.proposed.length > 0 && (
          <div data-needs-you-commands="" className="mt-1 text-[12px] text-ink-secondary">
            <p>{t("needsYou.checks.proposed")}</p>
            <ul className="mt-1 flex flex-col gap-1">
              {item.checks.proposed.slice(0, COMMANDS_SHOWN).map(({ kind, command, times }, at) => (
                <li key={at} className="rounded bg-inset px-1.5 py-1">
                  <span className="line-clamp-2 break-words font-mono text-[11.5px] text-ink">{`${kind}: ${command}`}</span>
                  {times > 1 && <span>{t("needsYou.checks.times", { count: times })}</span>}
                </li>
              ))}
            </ul>
            {item.checks.proposed.length > COMMANDS_SHOWN && <p className="mt-1">{t("needsYou.checks.more", { count: item.checks.proposed.length - COMMANDS_SHOWN })}</p>}
          </div>
        )}
        {isReviewItem(item) && (
          <div data-needs-you-reviewers="" className="mt-1 text-[12px] text-ink-secondary">
            {item.review.remedy === "pool" && <p>{t("needsYou.review.pool", { role: item.review.roleId })}</p>}
            {item.review.remedy === "bind" && !item.review.roleMissing && <p>{t(item.review.bots.length ? "needsYou.review.pick" : "needsYou.review.none", { role: item.review.roleId })}</p>}
            <ul className="mt-1.5 flex flex-col gap-1.5">
              {item.review.bots.map((reviewer) => (
                <li key={reviewer.botId} data-needs-you-reviewer={reviewer.botId} className="flex items-start gap-2 rounded-md bg-inset/60 px-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] text-ink">{botNames[reviewer.botId] ?? reviewer.botId}</p>
                    {reviewerLines(reviewer, item.review.roleId).map((line) => <p key={line} className="break-words">{line}</p>)}
                  </div>
                  <button type="button" data-needs-you-bind={reviewer.botId} disabled={pending} onClick={() => void bind(item, item.review.roleId, reviewer.botId)}
                    className="shrink-0 rounded-full border border-hairline/60 px-2.5 py-1 max-md:min-h-11 text-[12px] text-ink hover:bg-raised disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
                    {t("needsYou.action.bind")}
                  </button>
                </li>
              ))}
            </ul>
            {item.review.work.length > 0 && (
              <div data-needs-you-unreviewed-work="" className="mt-2">
                <p>{t("needsYou.review.orAccept")}</p>
                <input type="text" data-needs-you-reason="" value={reasons[item.id] ?? ""} maxLength={500} disabled={pending}
                  onChange={(event) => { const value = event.target.value; setReasons((current) => ({ ...current, [item.id]: value })); }}
                  placeholder={t("needsYou.accept.reason")} aria-label={t("needsYou.accept.reason")}
                  className="mt-1.5 w-full rounded-md border border-hairline/60 bg-panel px-2 py-1 max-md:min-h-11 text-[12.5px] text-ink placeholder:text-ink-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus" />
                <ul className="mt-1.5 flex flex-col gap-1.5">
                  {item.review.work.map(({ runId, title, changedChecks }) => (
                    <li key={runId} className="flex items-center gap-2 rounded-md bg-inset/60 px-2 py-1.5">
                      <span className="min-w-0 flex-1 text-[12.5px] text-ink">
                        <span className="block truncate">{title ?? runId}</span>
                        {changedChecks && <span className="block text-[12px] text-ink-secondary">{t(HELD_FOR_CHECKS[changedChecks])}</span>}
                      </span>
                      <button type="button" data-needs-you-accept={runId} disabled={pending || !(reasons[item.id] ?? "").trim()} onClick={() => void acceptReview(item, runId)}
                        className="shrink-0 rounded-full border border-hairline/60 px-2.5 py-1 max-md:min-h-11 text-[12px] text-ink hover:bg-raised disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
                        {t("needsYou.action.accept")}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {action.kind === "acceptReview" && item.run?.breaks?.length ? (
          <div data-needs-you-breaks="" className="mt-1 text-[12px] text-ink-secondary">
            <p>{t("needsYou.accept.breaks")}</p>
            <ul className="mt-1 flex flex-col gap-1">
              {item.run.breaks.map((quote) => <li key={quote} className="break-words rounded bg-inset/60 px-1.5 py-1 text-ink">{`\u201C${quote}\u201D`}</li>)}
            </ul>
          </div>
        ) : null}
        {action.kind === "acceptReview" && (
          <input type="text" data-needs-you-reason="" value={reasons[item.id] ?? ""} maxLength={500} disabled={pending}
            onChange={(event) => { const value = event.target.value; setReasons((current) => ({ ...current, [item.id]: value })); }}
            placeholder={t("needsYou.accept.reason")} aria-label={t("needsYou.accept.reason")}
            className="mt-2 w-full rounded-md border border-hairline/60 bg-panel px-2 py-1 max-md:min-h-11 text-[12.5px] text-ink placeholder:text-ink-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus" />
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <button type="button" data-needs-you-main="" disabled={pending || (action.kind === "acceptReview" && !(reasons[item.id] ?? "").trim())} onClick={() => act(item, index)}
            className="rounded-full bg-accent px-3 py-1 max-md:min-h-11 max-md:px-4 text-[12.5px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
            {t(MAIN_LABEL[action.kind])}
          </button>
          {action.kind === "decide" && (
            <button type="button" data-needs-you-deny="" disabled={pending}
              onClick={() => { lastIndex.current = index; decide(item, action.threadId, action.requestId, "deny"); }}
              className="rounded-full border border-danger/40 px-2.5 py-1 max-md:min-h-11 max-md:px-4 text-[12px] text-danger hover:bg-danger/10 disabled:opacity-50">
              {t("needsYou.action.deny")}
            </button>
          )}
          <span className="flex-1" />
          {later ? (
            <button type="button" className={quiet} onClick={() => void saveRead([item.id], "new")}>{t("needsYou.action.back")}</button>
          ) : item.blocking ? (
            <button type="button" className={quiet} onClick={() => { lastIndex.current = index; void saveRead([item.id], "later"); }}>{t("needsYou.action.later")}</button>
          ) : (
            <button type="button" className={quiet} onClick={() => { lastIndex.current = index; void saveRead([item.id], "seen"); }}>{t("needsYou.action.dismiss")}</button>
          )}
        </div>
      </li>
    );
  };

  // "All clear" only when nothing at all waits: items put aside show
  // under their counted Later group instead.
  const empty = groups.open.length === 0;
  const Chevron = laterOpen ? ChevronDown : ChevronRight;
  const OtherChevron = otherOpen ? ChevronDown : ChevronRight;
  const otherMode = workMode === "code" ? "personal" : "code";
  return createPortal(
    <div
      ref={trayRef}
      id={id}
      role="dialog"
      aria-labelledby={titleId}
      data-needs-you-tray=""
      onKeyDown={onListKey}
      style={place ? { left: place.left, top: place.top } : undefined}
      className={cn(
        "fixed z-50 flex flex-col overflow-hidden bg-menu text-ink animate-pop-in",
        place
          ? "max-h-[calc(100vh-16px)] w-[380px] max-w-[calc(100vw-16px)] rounded-xl border border-hairline/50 shadow-2xl shadow-black/40"
          : "inset-0",
      )}
    >
      <div className="flex items-center gap-2 border-b border-hairline/40 px-3 py-2.5">
        <Inbox size={15} aria-hidden="true" className="text-ink-secondary" />
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-[14px] font-medium">{t("needsYou.title")}</h2>
        <button type="button" data-needs-you-close="" onClick={() => onClose(true)} aria-label={t("needsYou.close")} title={t("needsYou.close")}
          className="flex size-8 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      {error && <p role="alert" className="border-b border-hairline/40 px-3 py-1.5 text-[12px] text-danger">{error}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {items === null ? (
          <p className="px-3 py-6 text-center text-[13px] text-ink-secondary">{t("needsYou.loading")}</p>
        ) : empty && (groups.later.length > 0 || groups.other.length > 0) ? null : empty ? (
          <div data-needs-you-empty="" className="px-3 py-6 text-center">
            <p className="text-[13.5px] font-medium">{t("needsYou.empty.title")}</p>
            <p className="mt-1 text-[12.5px] text-ink-secondary">
              {working === 0 ? t("needsYou.empty.idle") : working === 1 ? t("needsYou.empty.workingOne") : t("needsYou.empty.working", { count: working })}
            </p>
          </div>
        ) : (
          <ul aria-label={t("needsYou.title")} className="flex flex-col gap-0.5">
            {groups.open.map((item, index) => row(item, index, false))}
          </ul>
        )}
        {groups.other.length > 0 && (
          // UI-21: the other mode's asks, after this mode's, behind a counted chip
          <section data-needs-you-other={otherMode} className={cn("mt-1", groups.open.length > 0 && "border-t border-hairline/40 pt-1")}>
            <button type="button" aria-expanded={otherOpen} onClick={() => setOtherOpen((value) => !value)}
              className="flex w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-left text-[12px] text-ink-secondary hover:bg-raised hover:text-ink">
              <OtherChevron size={13} aria-hidden="true" />
              <span data-needs-you-other-chip="" className="rounded border border-hairline/50 px-1.5 py-px">
                {t("needsYou.otherMode", { mode: t(MODE_LABEL[otherMode]), count: groups.other.length })}
              </span>
            </button>
            {otherOpen && (
              <ul aria-label={t("needsYou.otherModeAria", { mode: t(MODE_LABEL[otherMode]) })} className="flex flex-col gap-0.5">
                {groups.other.map((item, index) => row(item, groups.open.length + index, false))}
              </ul>
            )}
          </section>
        )}
        {groups.later.length > 0 && (
          <section data-needs-you-later="" className="mt-1 border-t border-hairline/40 pt-1">
            <button type="button" aria-expanded={laterOpen} onClick={() => setLaterOpen((value) => !value)}
              className="flex w-full items-center gap-1.5 rounded-md px-3 py-1.5 text-left text-[12px] text-ink-secondary hover:bg-raised hover:text-ink">
              <Chevron size={13} aria-hidden="true" />
              {t("needsYou.later.title", { count: groups.later.length })}
            </button>
            {laterOpen && (
              <ul aria-label={t("needsYou.later.aria")} className="flex flex-col gap-0.5">
                {groups.later.map((item, index) => row(item, groups.open.length + (otherOpen ? groups.other.length : 0) + index, true))}
              </ul>
            )}
          </section>
        )}
      </div>
    </div>,
    document.body,
  );
}
