// The scrolling transcript of a 1:1 chat or a room: which rows mount, when
// the pane follows the bottom, and how it holds still while rows are
// prepended. ChatView and GroupView both use this one copy, so a viewport fix
// lands once.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DependencyList,
  type PointerEvent,
  type TouchEvent,
  type WheelEvent,
} from "react";
import { BOTTOM_FOLLOW_THRESHOLD, shouldResumeBottomFollow, useBottomFollowResize } from "@/lib/bottom-follow";
import { useFocusMessage } from "@/lib/focus-message";
import {
  TRANSCRIPT_WINDOW_SIZE,
  expandWindowStart,
  focusWindowRange,
  followWindowStart,
  resolveTranscriptWindow,
  tailWindowStart,
} from "@/lib/transcript-window";
import { useAppSelector, shallowEqual, useStoreActions } from "@/state/app-store";

export const AUTO_EXPAND_TOP_THRESHOLD = 250;

/** Where a reader who scrolled away left a conversation: the row at the top
 * of the pane and how far below the pane's top edge it sat. Kept for this
 * window's session, per conversation, so coming back lands there instead of
 * at the bottom (S6). A reader who was following the end has no entry and
 * comes back to the end, as before. */
type ReadingPlace = { anchorId: string; offset: number };
const readingPlaces = new Map<string, ReadingPlace>();
const MAX_READING_PLACES = 100;
function rememberPlace(key: string, place: ReadingPlace | null): void {
  readingPlaces.delete(key);
  if (!place) return;
  readingPlaces.set(key, place);
  if (readingPlaces.size > MAX_READING_PLACES) readingPlaces.delete(readingPlaces.keys().next().value!);
}
/** Test seam: forget every remembered place. */
export function forgetReadingPlaces(): void {
  readingPlaces.clear();
}

/** Where a row is drawn. Most rows are `display: contents` wrappers with no
 * box of their own: their children's boxes, top to bottom, are the row. */
function rowBox(row: Element): { top: number; bottom: number } | null {
  const own = row.getBoundingClientRect();
  if (own.width > 0 || own.height > 0) return own;
  let box: { top: number; bottom: number } | null = null;
  for (const child of row.children) {
    const part = rowBox(child);
    if (part) box = box ? { top: Math.min(box.top, part.top), bottom: Math.max(box.bottom, part.bottom) } : part;
  }
  return box;
}

/** The first row whose bottom is below the pane's top edge, and its offset. */
function readingPlaceIn(pane: HTMLElement): ReadingPlace | null {
  const top = pane.getBoundingClientRect().top;
  for (const row of pane.querySelectorAll<HTMLElement>("[data-mid]")) {
    const box = rowBox(row);
    if (box && box.bottom > top) return { anchorId: row.dataset.mid!, offset: box.top - top };
  }
  return null;
}

export function useTranscriptViewport<T extends { id: string; role?: string }>({
  ownerId,
  threadId,
  messages,
  pinOn,
  transcriptShown = true,
  hasMore = false,
  holdStill = false,
}: {
  /** The bot or room. Opening another conversation — another owner, or
   * another thread of this owner — re-arms bottom-follow. */
  ownerId: string;
  threadId: string;
  /** The full transcript. Only a window of it mounts. */
  messages: readonly T[];
  /** Besides a new row, what moves a following reader to the end: busy
   * flags, the composer's padding. Same length on every render. */
  pinOn: DependencyList;
  /** False while something else covers the transcript (a room's set-up form). */
  transcriptShown?: boolean;
  /** True when older messages remain on the server before messages[0]. */
  hasMore?: boolean;
  /** True while the person works inside the transcript (editing a message):
   * the pane stops following the bottom, so a row growing or a new row does
   * not scroll their place away. Scrolling back to the end re-arms it. */
  holdStill?: boolean;
}) {
  const state = useAppSelector((store) => ({ focusMessage: store.focusMessage, loadingOlder: store.loadingOlder }), shallowEqual);
  const { dispatch } = useStoreActions();
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);

  // Scroll pinning: follow the bottom while the user hasn't scrolled away.
  // Follow breaks ONLY on an upward user gesture (wheel/touch/scrollbar/
  // keys), never on scroll position checks — content growth flickers "at
  // bottom" false for a frame, and breaking there kills follow permanently
  // (upstream-verified failure). Scrolling back to the end re-arms it.
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  const touchY = useRef(0);

  // Windowed transcript: only a tail of the thread mounts (screenshots make
  // full threads DOM-heavy). The boundary is per owner+thread; a render-phase
  // reset re-tails it on switch so the old thread's boundary never flashes
  // into the new one. While the reader follows the bottom, new rows slide the
  // boundary up so the window stays one window long, except that it stops at
  // the person's newest message while that message is mounted and at most one
  // more window back: the question stays on screen while a turn of hidden tool
  // steps answers it, and the window never passes two windows. A thread that
  // shrinks (a branch switch) re-tails it (followWindowStart). The boundary
  // holds still once they have scrolled away, so the rows they are reading
  // stay put.
  // Callers derive everything else (last reply, working dots) from the FULL
  // list.
  const transcriptKey = `${ownerId}:${threadId}`;
  const tailStart = tailWindowStart(messages.length);
  const [transcriptWindow, setTranscriptWindow] = useState<{
    key: string;
    start: number;
    end: number | null;
  }>(() => ({
    key: transcriptKey,
    start: tailStart,
    end: null,
  }));
  const switched = transcriptWindow.key !== transcriptKey;
  const nextStart = switched
    ? tailStart
    : follow && transcriptWindow.end === null
      ? followWindowStart(messages, transcriptWindow.start)
      : transcriptWindow.start;
  if (switched || nextStart !== transcriptWindow.start) {
    setTranscriptWindow({ key: transcriptKey, start: nextStart, end: null });
  }
  const {
    visible: windowedMessages,
    hiddenCount,
    laterCount,
    startIndex,
    endIndex,
  } = useMemo(
    () => resolveTranscriptWindow(messages, transcriptWindow.start, TRANSCRIPT_WINDOW_SIZE, transcriptWindow.end),
    [messages, transcriptWindow.start, transcriptWindow.end],
  );

  const setBottomFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);
  useBottomFollowResize(scrollRef, transcriptRef, followRef, transcriptShown ? transcriptKey : null);

  // Before the browser reports the edit box's new size, so the resize
  // observer above does not pin the pane back to the end.
  useLayoutEffect(() => {
    if (holdStill) setBottomFollow(false);
  }, [holdStill, setBottomFollow]);

  // Where the reader is, kept current while they read away from the end and
  // stored for this conversation when they leave it (S6).
  const place = useRef<{ key: string; place: ReadingPlace | null }>({ key: transcriptKey, place: null });
  const notePlace = () => {
    const el = scrollRef.current;
    place.current = { key: transcriptKey, place: el && !followRef.current ? readingPlaceIn(el) : null };
  };
  // A reader coming back to a conversation they left mid-scroll lands on the
  // row they were reading, once its rows are here; anyone else lands at the
  // end. The search-focus effect below still turns follow off for a jump.
  const restoring = useRef<{ key: string; place: ReadingPlace } | null>(null);
  const arrived = useRef<string | null>(null);
  useEffect(() => {
    setBottomFollow(true);
    place.current = { key: transcriptKey, place: readingPlaces.get(transcriptKey) ?? null };
    return () => {
      // leaving this conversation (another thread, or the view unmounting)
      if (place.current.key === transcriptKey) rememberPlace(transcriptKey, place.current.place);
    };
  }, [transcriptKey, setBottomFollow]);
  useEffect(() => {
    if (arrived.current === transcriptKey || !messages.length) return;
    arrived.current = transcriptKey;
    const saved = readingPlaces.get(transcriptKey);
    const anchorIndex = saved ? messages.findIndex((message) => message.id === saved.anchorId) : -1;
    if (!saved || anchorIndex < 0) {
      // nothing remembered, or the row is gone (another branch, a cleared
      // thread): the pane follows the end, as before
      place.current = { key: transcriptKey, place: null };
      return;
    }
    // Declared before the effect that pins a following pane to its end, so
    // that one sees the pane no longer following and leaves it here.
    setBottomFollow(false);
    restoring.current = { key: transcriptKey, place: saved };
    // the row may already be mounted; otherwise the wider window mounts it
    applyRestore();
    setTranscriptWindow({ key: transcriptKey, start: Math.min(tailWindowStart(messages.length), Math.max(0, anchorIndex - 2)), end: null });
  }, [transcriptKey, messages, setBottomFollow]);
  // Put the remembered row back where it sat, once it is mounted.
  const applyRestore = () => {
    const pending = restoring.current;
    const el = scrollRef.current;
    if (!pending || pending.key !== transcriptKey || !el) return;
    const row = [...el.querySelectorAll<HTMLElement>("[data-mid]")].find((node) => node.dataset.mid === pending.place.anchorId);
    const box = row && rowBox(row);
    if (!box) return;
    restoring.current = null;
    el.scrollTop += box.top - el.getBoundingClientRect().top - pending.place.offset;
    previousScrollTop.current = el.scrollTop;
  };
  useLayoutEffect(applyRestore);

  // A search result may be hundreds of rows before the mounted tail. Open a
  // bounded window around it first; useFocusMessage then scrolls and flashes
  // the row after React commits that window.
  const appliedFocus = useRef<number | null>(null);
  useEffect(() => {
    const focus = state.focusMessage;
    if (!focus || focus.consumed || focus.threadId !== threadId || appliedFocus.current === focus.nonce) return;
    const targetIndex = messages.findIndex((message) => message.id === focus.messageId);
    if (targetIndex < 0) return;
    appliedFocus.current = focus.nonce;
    const range = focusWindowRange(messages.length, targetIndex);
    setBottomFollow(false);
    setTranscriptWindow({ key: transcriptKey, start: range.start, end: range.end });
  }, [threadId, messages, setBottomFollow, state.focusMessage, transcriptKey]);
  useFocusMessage(threadId, messages.length > 0);

  // deps track the FULL messages.length, so expanding the window (which only
  // changes windowedMessages) can never re-trigger this bottom scrollTo.
  // `follow` is intentionally omitted: flipping it true used to yank the
  // viewport to the end. Re-pinning only arms future content; Jump to latest
  // and this effect on new rows do the scrolling.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
    previousScrollTop.current = el.scrollTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinOn is the caller's dependency list
  }, [transcriptKey, messages.length, ...pinOn]);

  // Rows prepended at the front — Show earlier widening the local window, or
  // an older page arriving from the server — would push the row under the
  // reader down. Capture the height first, then after the commit shift
  // scrollTop by the growth so that row stays put (browser scroll anchoring
  // is disabled on this container). The capture belongs to the thread it was
  // taken in, and transcriptKey is a dependency so a switch drops a capture
  // from the thread being left instead of shifting the new one.
  const preExpandHeight = useRef<{ key: string; height: number } | null>(null);
  const expandingRef = useRef(false);

  const holdRowForPrepend = () => {
    preExpandHeight.current = scrollRef.current ? { key: transcriptKey, height: scrollRef.current.scrollHeight } : null;
    // reading scrollback: a mid-expand stream event must not pin the bottom
    setBottomFollow(false);
  };
  const oldestId = messages[0]?.id;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const captured = preExpandHeight.current;
    if (!captured || !el) {
      expandingRef.current = false;
      return;
    }
    preExpandHeight.current = null;
    if (captured.key !== transcriptKey) {
      expandingRef.current = false;
      return;
    }
    el.scrollTop += el.scrollHeight - captured.height;
    // keep the resume-follow heuristic from reading the restore as a
    // downward user scroll
    previousScrollTop.current = el.scrollTop;
    expandingRef.current = false;
  }, [transcriptWindow.start, oldestId, transcriptKey]);

  const showEarlier = () => {
    holdRowForPrepend();
    const start = expandWindowStart(startIndex);
    setTranscriptWindow((w) => ({ ...w, start }));
  };
  const showLater = () => {
    setBottomFollow(false);
    const nextEnd = Math.min(messages.length, endIndex + TRANSCRIPT_WINDOW_SIZE);
    setTranscriptWindow((w) => ({ ...w, end: nextEnd >= messages.length ? null : nextEnd }));
  };
  // Scrollback across the network: the snapshot holds a bounded page, and
  // everything before it is still on the server.
  const olderPending = Boolean(state.loadingOlder[threadId]);
  const loadOlder = () => {
    holdRowForPrepend();
    dispatch({ type: "loadOlderMessages", threadId });
  };

  useEffect(() => {
    if (!olderPending) expandingRef.current = false;
  }, [olderPending]);

  // Seamless reverse infinite scroll: automatically reveals earlier messages
  // when scrolling up near the top.
  const triggerAutoEarlier = useCallback(() => {
    if (expandingRef.current) return;
    if (hiddenCount > 0) {
      expandingRef.current = true;
      holdRowForPrepend();
      const start = expandWindowStart(startIndex);
      setTranscriptWindow((w) => ({ ...w, start }));
    } else if (hasMore && !olderPending) {
      expandingRef.current = true;
      holdRowForPrepend();
      dispatch({ type: "loadOlderMessages", threadId });
    }
  }, [hiddenCount, startIndex, hasMore, olderPending, threadId, dispatch, transcriptKey]);

  useEffect(() => {
    const sentinel = topSentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry?.isIntersecting && !followRef.current) {
          triggerAutoEarlier();
        }
      },
      { root, rootMargin: "250px 0px 0px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [triggerAutoEarlier]);

  // keyboard is a scroll gesture too (upstream lesson): PageUp/Home/ArrowUp
  // break follow like an upward wheel; the at-end onScroll check re-arms it.
  // ArrowUp only counts outside inputs — in the composer it edits, not scrolls.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
      if (e.key === "PageUp" || ((e.key === "Home" || e.key === "ArrowUp") && !typing)) {
        setBottomFollow(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setBottomFollow]);

  const atEnd = () => {
    const el = scrollRef.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
  };
  const jumpToLatest = () => {
    setBottomFollow(true);
    place.current = { key: transcriptKey, place: null };
    setTranscriptWindow({ key: transcriptKey, start: tailStart, end: null });
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    });
  };

  // For the scrolling element, next to ref={scrollRef}.
  const scrollHandlers = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      // grabbing the scrollbar is a scroll gesture too — the lane lives
      // past the content box (clientWidth excludes it)
      const el = scrollRef.current;
      if (el && e.target === el && e.nativeEvent.offsetX >= el.clientWidth) setBottomFollow(false);
    },
    onWheel: (e: WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        setBottomFollow(false);
        const el = scrollRef.current;
        if (el && el.scrollTop <= AUTO_EXPAND_TOP_THRESHOLD) {
          triggerAutoEarlier();
        }
      } else if (atEnd()) {
        setBottomFollow(true);
      }
    },
    onTouchStart: (e: TouchEvent<HTMLDivElement>) => {
      touchY.current = e.touches[0]?.clientY ?? 0;
    },
    onTouchMove: (e: TouchEvent<HTMLDivElement>) => {
      const y = e.touches[0]?.clientY ?? 0;
      if (y > touchY.current + 4) {
        setBottomFollow(false);
        const el = scrollRef.current;
        if (el && el.scrollTop <= AUTO_EXPAND_TOP_THRESHOLD) {
          triggerAutoEarlier();
        }
      } else if (atEnd()) {
        setBottomFollow(true);
      }
    },
    onScroll: () => {
      const el = scrollRef.current;
      if (!el) return;
      notePlace();
      const scrollTop = el.scrollTop;
      const resume = shouldResumeBottomFollow({
        following: followRef.current,
        previousScrollTop: previousScrollTop.current,
        scrollTop,
        distanceFromBottom: el.scrollHeight - scrollTop - el.clientHeight,
      });
      previousScrollTop.current = scrollTop;
      if (resume) {
        setBottomFollow(true);
        place.current = { key: transcriptKey, place: null };
      } else if (!followRef.current && scrollTop <= AUTO_EXPAND_TOP_THRESHOLD) {
        triggerAutoEarlier();
      }
    },
  };

  return {
    scrollRef,
    transcriptRef,
    topSentinelRef,
    transcriptKey,
    following: follow,
    windowedMessages,
    hiddenCount,
    laterCount,
    olderPending,
    hasEarlier: hiddenCount > 0 || Boolean(hasMore),
    showEarlier,
    showLater,
    loadOlder,
    jumpToLatest,
    scrollHandlers,
  };
}
