// The right panel's Library tab (UI-18): what the bot saved and shared in
// this chat, newest first, read from the server so it survives a reload
// (src/state/library.ts), then the files it changed and the folder it works
// in. A file opens right here: text, Markdown, HTML source and code as a
// preview, pictures as pictures. It opens through the copy kept when it was
// shared or through the reply that links it; the server checks that grant.
// A chat card names a file and the tab opens on it, highlighted.
import { ChevronRight, Download, FileText, LoaderCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LibraryEntry } from "../../../shared/api/library";
import type { Bot } from "@/state/store";
import { visibleMessages } from "@/state/store";
import { useThreadToolEvents } from "@/state/resources";
import { useAppSelector } from "@/state/app-store";
import { libraryEntryFor, useThreadLibrary } from "@/state/library";
import { shortPath } from "@/lib/short-path";
import { truncatePathMiddle } from "@/lib/display-format";
import { openSharedFile, sharedFileProblem, sharedFileSource, type SharedFileSource, type SharedFileTarget, type SharedFileVersion } from "@/lib/shared-files";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { CopyButton } from "../CopyableValue";
import { DocumentPreviewContent, SharedFileSourceNote, documentPreviewKind } from "../DocumentPreview";
import { ComputerFilesPane } from "../ComputerFilesPane";

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

/** How an entry opens: its kept copy first, the reply that links it next. */
export function libraryTarget(threadId: string, entry: LibraryEntry): SharedFileTarget | null {
  if (entry.snapshot && !entry.snapshot.evicted) return { kind: "library", threadId, id: entry.snapshot.id };
  if (entry.link) return { kind: "message", threadId, messageId: entry.link.messageId, path: entry.link.href };
  return null;
}

/** The short word under an entry's name. */
export function libraryBadge(entry: LibraryEntry): string {
  if (entry.snapshot && !entry.snapshot.evicted) return t("library.copyKept");
  if (entry.snapshot?.evicted) return t("library.copyRemoved");
  if (entry.link) return t("library.shared");
  return t("library.notShared");
}

function ImagePreview({ target, name }: { target: SharedFileTarget; name: string }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; url: string; source: SharedFileSource } | { status: "failed"; problem: ReturnType<typeof sharedFileProblem> }>({ status: "loading" });
  const [version, setVersion] = useState<SharedFileVersion | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const key = target.kind === "library" ? target.id : `${target.messageId}:${target.path}`;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    setState({ status: "loading" });
    void (async () => {
      try {
        const response = await openSharedFile(target, controller.signal, version);
        const source = sharedFileSource(response);
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setState({ status: "ready", url, source });
      } catch (reason) {
        if (!controller.signal.aborted) setState({ status: "failed", problem: sharedFileProblem(reason) });
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
    // `target` is read through its key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version, attempt]);
  if (state.status === "loading") return <div role="status" className="flex justify-center p-6 text-ink-secondary"><LoaderCircle size={16} className="animate-spin" /></div>;
  if (state.status === "failed") {
    return (
      <div className="p-4 text-center text-[12.5px]">
        <p role="alert" className="text-ink-secondary">{t(state.problem.text)}</p>
        {state.problem.retry && <button type="button" onClick={() => setAttempt((n) => n + 1)} className="mt-2 rounded-lg border border-hairline px-3 py-1.5 hover:bg-raised">{t("chat.retry")}</button>}
      </div>
    );
  }
  return (
    <div className="min-w-0">
      <SharedFileSourceNote source={state.source} onOpenCurrent={() => setVersion("current")} />
      <img src={state.url} alt={name} className="max-h-[60vh] max-w-full rounded-lg object-contain" />
    </div>
  );
}

/** Save the file the entry opens, through the same grant. */
function DownloadButton({ target, name }: { target: SharedFileTarget; name: string }) {
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const save = async () => {
    setState("saving");
    try {
      const response = await openSharedFile(target, new AbortController().signal);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return (
    <button type="button" onClick={() => void save()} disabled={state === "saving"} className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:cursor-wait">
      {state === "saving" ? <LoaderCircle size={13} className="animate-spin" /> : <Download size={13} aria-hidden="true" />}
      {state === "failed" ? t("attach.downloadFailed") : t("library.download")}
    </button>
  );
}

function LibraryPreview({ entry, threadId }: { entry: LibraryEntry; threadId: string }) {
  const target = libraryTarget(threadId, entry);
  if (!target) {
    return (
      <p className="px-3 pb-3 text-[12px] leading-5 text-ink-secondary" data-library-preview="closed">
        {entry.snapshot?.evicted ? t("files.problem.copyRemoved") : t("library.notSharedHintPlain")}
      </p>
    );
  }
  const kind = documentPreviewKind(entry.name);
  return (
    <div className="min-w-0 border-t border-hairline/30 px-3 py-3" data-library-preview={target.kind}>
      {kind ? (
        <DocumentPreviewContent key={`${entry.key}:${kind}`} target={target} name={entry.name} kind={kind} />
      ) : IMAGE.test(entry.name) ? (
        <ImagePreview target={target} name={entry.name} />
      ) : (
        <p className="text-[12px] text-ink-secondary">{t("library.noPreview")}</p>
      )}
      <div className="mt-2 flex justify-end">
        <DownloadButton target={target} name={entry.name} />
      </div>
    </div>
  );
}

export function LibraryTab({ bot }: { bot: Bot }) {
  const events = useThreadToolEvents(bot.threadId);
  const replies = visibleMessages(bot).filter((message) => message.role === "bot" && message.kind === "text").length;
  const { items, status, retry } = useThreadLibrary(bot.threadId, events, replies);
  const focus = useAppSelector((state) => state.libraryFocus);
  const { capabilities } = useDesktopCapabilities();
  const home = capabilities.host.homeDir;
  const [selected, setSelected] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());

  // A chat card asked for one file: open it here, scroll to it, mark it.
  // Once per ask (`at`), and again when the list first lists the file.
  const focusAt = focus?.threadId === bot.threadId ? focus.at : null;
  const focusedKey = useMemo(
    () => (focus && focus.threadId === bot.threadId ? libraryEntryFor(items, focus)?.key ?? null : null),
    [focus, items, bot.threadId],
  );
  useEffect(() => {
    if (focusAt === null || !focusedKey) return;
    setSelected(focusedKey);
    setFlash(focusedKey);
    rows.current.get(focusedKey)?.scrollIntoView?.({ block: "nearest" });
    const timer = setTimeout(() => setFlash(null), 2_400);
    return () => clearTimeout(timer);
  }, [focusAt, focusedKey]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-library-tab>
      <div className="px-5 pt-3">
        <div className="rounded-xl bg-card p-4">
          <div className="text-[13px] font-medium text-ink">{t("library.saved", { name: bot.name })}</div>
          {status === "failed" && items.length === 0 ? (
            <div className="mt-2 text-[12px] leading-5 text-ink-secondary">
              {t("library.loadFailed")}{" "}
              <button type="button" onClick={retry} className="font-medium text-accent-text hover:underline">{t("chat.retry")}</button>
            </div>
          ) : items.length === 0 ? (
            <p className="mt-2 text-[12px] leading-5 text-ink-secondary">{status === "loading" ? t("library.loading") : t("library.empty", { name: bot.name })}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {items.map((entry) => {
                const open = selected === entry.key;
                return (
                  <li
                    key={entry.key}
                    ref={(node) => { if (node) rows.current.set(entry.key, node); else rows.current.delete(entry.key); }}
                    className={cn("min-w-0 rounded-lg transition-shadow", open && "bg-inset/60", flash === entry.key && "ring-2 ring-accent/60")}
                    data-library-item={entry.path}
                    data-library-focused={flash === entry.key ? "" : undefined}
                  >
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setSelected(open ? null : entry.key)}
                      className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                    >
                      <FileText size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{entry.name}</span>
                      <span className="shrink-0 text-[11px] text-ink-tertiary">{libraryBadge(entry)}</span>
                      <ChevronRight size={12} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", open && "rotate-90")} />
                    </button>
                    <div className="flex min-w-0 items-center gap-1 px-2.5 pb-1">
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-tertiary" title={entry.path} tabIndex={0} aria-label={`${t("path.fullLabel")}: ${entry.path}`}>
                        {truncatePathMiddle(shortPath(entry.path, home), 48)}
                      </span>
                      <CopyButton value={entry.path} label={t("path.copyFull")} />
                    </div>
                    {open && <LibraryPreview entry={entry} threadId={bot.threadId} />}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      <ComputerFilesPane bot={bot} />
    </div>
  );
}
