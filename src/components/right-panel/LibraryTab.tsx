// The right panel's Library tab (UI-18): what the bot saved in this chat,
// newest first, then the files it changed and the folder it works in. A
// saved file opens here (preview and download) when one of the bot's
// replies shares it; the server only opens files a reply links, so one it
// has not shared says so instead of offering a dead button.
import { FileText } from "lucide-react";
import { useMemo } from "react";
import type { Bot } from "@/state/store";
import type { ToolEvent } from "../../../shared/tool-events";
import { useThreadToolEvents } from "@/state/resources";
import { shortPath } from "@/lib/short-path";
import { truncatePathMiddle } from "@/lib/display-format";
import { t } from "@/lib/i18n";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { AttachedFileChip } from "../AttachmentPreview";
import { CopyButton } from "../CopyableValue";
import { attachmentBasename } from "@/lib/composer-attachments";
import { ComputerFilesPane, sharedFileReferences } from "../ComputerFilesPane";

export interface SavedFile {
  path: string;
  name: string;
  /** A reply that shares it, so it can be opened. */
  shared?: ReturnType<typeof sharedFileReferences> extends Map<string, infer V> ? V : never;
}

/** Files the bot saved in this thread, newest first: every file Hattera saw
 * it write (file_saved events), then files its replies shared. One entry
 * per path. */
export function savedFiles(bot: Bot, events: readonly ToolEvent[] | undefined): SavedFile[] {
  const shared = sharedFileReferences(bot);
  const seen = new Set<string>();
  const out: SavedFile[] = [];
  for (const event of [...(events ?? [])].reverse()) {
    if (event.type !== "file_saved" || event.status !== "done" || seen.has(event.path)) continue;
    seen.add(event.path);
    out.push({ path: event.path, name: attachmentBasename(event.path), shared: shared.get(event.path) });
  }
  for (const reference of shared.values()) {
    const path = reference.file.path;
    if (seen.has(path) || out.some((file) => file.shared === reference)) continue;
    seen.add(path);
    out.push({ path, name: reference.file.name || attachmentBasename(path), shared: reference });
  }
  return out;
}

export function LibraryTab({ bot }: { bot: Bot }) {
  const events = useThreadToolEvents(bot.threadId);
  const { capabilities } = useDesktopCapabilities();
  const home = capabilities.host.homeDir;
  const files = useMemo(() => savedFiles(bot, events), [bot, events]);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-library-tab>
      <div className="px-5 pt-3">
        <div className="rounded-xl bg-card p-4">
          <div className="text-[13px] font-medium text-ink">{t("library.saved", { name: bot.name })}</div>
          {files.length === 0 ? (
            <p className="mt-2 text-[12px] leading-5 text-ink-secondary">{t("library.empty", { name: bot.name })}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {files.map((file) => (
                <li key={file.path} className="min-w-0 rounded-lg py-1" data-library-item={file.path}>
                  {file.shared ? (
                    <AttachedFileChip
                      file={{ ...file.shared.file, name: file.name }}
                      message={file.shared.message}
                      linked={file.shared.file.linked}
                      className="w-full max-w-none"
                    />
                  ) : (
                    <div className="flex min-w-0 items-center gap-2 px-2.5 py-2" title={t("library.notSharedHint", { name: bot.name })}>
                      <FileText size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{file.name}</span>
                      <span className="shrink-0 text-[11px] text-ink-tertiary">{t("library.notShared")}</span>
                    </div>
                  )}
                  <div className="mt-1 flex min-w-0 items-center gap-1 px-2.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-tertiary" title={file.path} tabIndex={0} aria-label={`${t("path.fullLabel")}: ${file.path}`}>
                      {truncatePathMiddle(shortPath(file.path, home), 48)}
                    </span>
                    <CopyButton value={file.path} label={t("path.copyFull")} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <ComputerFilesPane bot={bot} />
    </div>
  );
}
