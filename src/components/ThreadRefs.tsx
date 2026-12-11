// Every thread the person can see, as link targets for "#Title" mentions
// in chat text. One memoized list for the whole app: bubbles inside the
// memoized transcript subscribe to this context, not to the store, so a
// stream delta or an unrelated bot patch never re-renders their markdown —
// only a new, renamed or removed thread does.
import { MentionText } from "./MentionText";
import type { MentionPeer } from "@/lib/mentions";
import { createContext, Fragment, useContext, useMemo, useRef, type ReactNode } from "react";
import { openThread, useStore, type Action, type AppState, type Bot, type Group, type ThreadTarget } from "@/state/store";
import { openView, showChatNotice } from "@/lib/router/app-routes";
import type { Route } from "@/lib/router/routes";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import { parseBotRefUrl, parseThreadRefUrl, resolveThreadRefAddress, splitThreadRefsForDisplay, type ThreadRefCandidate } from "@/lib/thread-refs";

export interface ThreadRefsValue {
  threads: ThreadRefCandidate[];
  /** the bot whose chat is open; its own thread wins a shared title */
  currentBotId?: string;
}

export const ThreadRefsContext = createContext<ThreadRefsValue>({ threads: [] });

export function useThreadRefs(): ThreadRefsValue {
  return useContext(ThreadRefsContext);
}

/** Bot threads newest first (the order the store keeps them), then room
 * threads. A room is its own "bot" here: opening its thread goes through
 * the same openThread lookup, which finds rooms by thread id. */
export function collectThreadRefs(
  bots: ReadonlyArray<Pick<Bot, "id" | "name" | "tasks">>,
  groups: ReadonlyArray<Pick<Group, "id" | "name" | "tasks" | "dm">>,
): ThreadRefCandidate[] {
  const refs: ThreadRefCandidate[] = [];
  for (const bot of bots) {
    for (const task of bot.tasks ?? []) {
      refs.push({ botId: bot.id, botName: bot.name, threadId: task.threadId, title: task.title, activeAt: task.createdAt });
    }
  }
  for (const group of groups) {
    if (group.dm) continue;
    for (const task of group.tasks ?? []) {
      refs.push({ botId: group.id, botName: group.name, threadId: task.threadId, title: task.title, activeAt: task.createdAt });
    }
  }
  return refs;
}

const signatureOf = (refs: ThreadRefCandidate[]) =>
  refs.map((ref) => `${ref.botId}\u0000${ref.threadId}\u0000${ref.title}\u0000${ref.activeAt ?? ""}\u0000${ref.botName}`).join("\u0001");

export function ThreadRefsProvider({ children }: { children: ReactNode }) {
  const { state } = useStore();
  const next = collectThreadRefs(state.bots, state.groups);
  const signature = signatureOf(next);
  // keep the array's identity while its contents are unchanged, so context
  // consumers only re-render for a real thread change
  const cache = useRef({ signature, threads: next });
  if (cache.current.signature !== signature) cache.current = { signature, threads: next };
  const threads = cache.current.threads;
  const currentBotId = state.selectedId;
  const value = useMemo(() => ({ threads, currentBotId }), [threads, currentBotId]);
  return <ThreadRefsContext.Provider value={value}>{children}</ThreadRefsContext.Provider>;
}

export interface ThreadLinkTarget extends ThreadTarget {
  title: string;
  botName: string;
}

/** A "#Title" mention. A button, not an anchor: there is no URL, and it
 * must work from the keyboard. Looks like the links around it. */
export function ThreadLink({ target, ambiguous, children }: { target: ThreadLinkTarget; ambiguous: boolean; children?: ReactNode }) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  return (
    <button
      type="button"
      data-thread-link={target.threadId}
      onClick={() => openThread(dispatch, target, state, showThreads)}
      title={ambiguous ? t("chat.openThreadOn", { title: target.title, name: target.botName }) : t("chat.openThread", { title: target.title })}
      className="inline break-words text-start text-accent underline decoration-accent/40 hover:decoration-accent"
    >
      {children}
    </button>
  );
}

/** The route a chat link from outside the app names (a browser or a
 * dashboard): the canonical openmausbot://thread/<id>?bot=<id> a chat's Copy
 * link makes is that bot's (or room's) thread, and openmausbot://bot/<id> is
 * a bot's (or a room's) current conversation, as its row would open it. A
 * thread link without an owner names the thread this window can place by its
 * id. Null when the link names nothing this window can place. */
export function chatLinkRoute(link: string, state: Pick<AppState, "bots" | "groups">): Route | null {
  const owner = parseBotRefUrl(link);
  if (owner) return { view: { kind: "bot", botId: owner.botId } };
  const address = parseThreadRefUrl(link);
  if (!address) return null;
  if (address.botId) return { view: { kind: "bot", botId: address.botId, threadId: address.threadId } };
  const ref = resolveThreadRefAddress(collectThreadRefs(state.bots, state.groups), address);
  return ref ? { view: { kind: "bot", botId: ref.botId, threadId: ref.threadId } } : null;
}

/** Open a chat link as the router opens its route. Only navigates. A chat
 * that is not here, or not the named owner's, opens what is left of it and
 * says so where the person can see it. */
export function openChatLink(dispatch: (action: Action) => void, link: string, state: AppState, threadsShown: boolean): boolean {
  const route = chatLinkRoute(link, state);
  if (!route) {
    showChatNotice(dispatch, state, { kind: "thread-gone", botName: null });
    return false;
  }
  return openView(dispatch, state, route.view, threadsShown);
}

/** The markdown `span` component's props when the remark plugin produced
 * a thread link; null for any other span. */
export function threadLinkFromProps(props: Record<string, unknown>): { target: ThreadLinkTarget; ambiguous: boolean } | null {
  const threadId = props["data-thread-id"];
  if (typeof threadId !== "string") return null;
  const text = (key: string) => {
    const value = props[key];
    return typeof value === "string" ? value : "";
  };
  return {
    target: { threadId, botId: text("data-thread-bot"), title: text("data-thread-title"), botName: text("data-thread-bot-name") },
    ambiguous: props["data-thread-ambiguous"] === "true",
  };
}

/** Plain text with its thread references linked — the person's own
 * messages, whose sends carry resolvable "#Title" runs and pasted links
 * as canonical markdown. When `peers` is given the plain
 * runs also carry the @mention highlight, so a line like "@Scout look at
 * #QA PR 245" gets both decorations, each from its own resolver. */
export function ThreadRefText({ text, peers, everyone = false }: {
  text: string; peers?: readonly MentionPeer[]; everyone?: boolean;
}) {
  const { threads, currentBotId } = useThreadRefs();
  const spans = useMemo(() => splitThreadRefsForDisplay(text, threads, currentBotId), [text, threads, currentBotId]);
  const plain = (run: string, key: number) =>
    peers ? <MentionText key={key} text={run} peers={peers} everyone={everyone} /> : <Fragment key={key}>{run}</Fragment>;
  if (!spans.some((span) => span.ref)) return plain(text, 0);
  return (
    <>
      {spans.map((span, index) => (span.ref
        ? <ThreadLink key={index} target={span.ref} ambiguous={span.ref.ambiguous}>{span.text}</ThreadLink>
        : plain(span.text, index)))}
    </>
  );
}
