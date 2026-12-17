// Chips for what is attached to the next message, plus the window-wide
// file drop that creates them. A long paste collapses into a card of its
// first lines instead of flooding the composer; a file dropped anywhere
// on the window attaches by path.
import { useEffect, useRef, useState } from "react";
import { ClipboardPaste, File as FileIcon, LoaderCircle, MessageSquareText, X } from "lucide-react";
import { t } from "@/lib/i18n";
import {
  attachmentImageUrl,
  intakeFiles,
  formatSize,
  pasteSummary,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { AttachmentPreviewDialog, previewImage, type PreviewImage } from "./AttachmentPreview";
import { CitationBadge } from "./CitationUI";
import type { CitationAttachment } from "@/lib/citations";

/** Electron 32 removed File.path — only the preload can name a file. */
export function pathForFile(file: File): string {
  return window.ogb?.getPathForFile?.(file) ?? "";
}

/** Renders pending attachments and their composer actions. */
export function ComposerAttachments({
  items,
  onAdd,
  onRemove,
  onChangeCitation,
  onDisplayInChatBox,
  allowImages = true,
  notice,
  onNotice,
  onPendingChange,
  uploadImage,
}: {
  items: Attachment[];
  onAdd: (attachments: Attachment[]) => void;
  onRemove: (id: string) => void;
  onChangeCitation: (citation: CitationAttachment) => void;
  onDisplayInChatBox: (attachment: PasteAttachment) => void;
  allowImages?: boolean;
  notice: string | null;
  onNotice: (notice: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
  uploadImage: (file: File) => Promise<Attachment | null>;
}) {
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  // dragenter/dragleave fire once per element crossed, so the overlay
  // tracks depth rather than the last event it happened to see
  const depth = useRef(0);
  const callbacks = useRef({ onAdd, onNotice, onPendingChange, allowImages, uploadImage });
  callbacks.current = { onAdd, onNotice, onPendingChange, allowImages, uploadImage };
  const pendingDrops = useRef(new Set<symbol>());

  useEffect(() => {
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onEnter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current += 1;
      setDragging(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    };
    // without preventDefault the window navigates to the dropped file and
    // the app is simply gone
    const onOver = (e: DragEvent) => {
      if (carriesFiles(e)) e.preventDefault();
    };
    const onDrop = async (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      // Same intake the attach button uses: a dropped file and a picked one
      // must not appear in a different order.
      const operation = Symbol("attachment-drop");
      pendingDrops.current.add(operation);
      callbacks.current.onPendingChange?.(true);
      try {
        const { attachments, notice: message } = await intakeFiles(files, {
          allowImages: callbacks.current.allowImages,
          getPath: pathForFile,
          uploadImage: callbacks.current.uploadImage,
        });
        if (attachments.length) callbacks.current.onAdd(attachments);
        if (message) callbacks.current.onNotice(message);
      } finally {
        if (pendingDrops.current.delete(operation)) callbacks.current.onPendingChange?.(false);
      }
    };

    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return (
    <>
      {dragging && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-10">
          <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/90 px-8 py-6 text-[14px] font-medium text-ink shadow-2xl">
            {t("composer.attachments.drop")}
          </div>
        </div>
      )}

      {notice && (
        <div className="mx-1 mb-1.5 mt-1 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            onClick={() => onNotice(null)}
            aria-label={t("composer.attachments.dismiss")}
            className="shrink-0 rounded p-0.5"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Compact chips along the box's top edge (C12): each one names what
          it is and has its remove button in sight, not only on hover. */}
      {items.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-1 pb-1 pt-1" data-composer-attachments>
          {items.map((a) =>
            a.kind === "citation" ? (
              <CitationBadge
                key={a.id}
                citation={a}
                onChange={onChangeCitation}
                onRemove={() => onRemove(a.id)}
              />
            ) : a.kind === "paste" ? (
              <Chip
                key={a.id}
                kind="paste"
                name={t("composer.attachments.pasted")}
                detail={pasteSummary(a)}
                title={a.text.slice(0, 4000)}
                onRemove={() => onRemove(a.id)}
                leading={<ClipboardPaste size={14} className="text-ink-secondary" aria-hidden="true" />}
                action={
                  <button
                    type="button"
                    onClick={() => onDisplayInChatBox(a)}
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
                    aria-label={t("composer.attachments.displayInBoxAria")}
                    title={t("composer.attachments.displayInBox")}
                  >
                    <MessageSquareText size={13} aria-hidden="true" />
                  </button>
                }
              />
            ) : a.kind === "image" ? (
              <Chip
                key={a.id}
                kind="image"
                name={a.name}
                detail={a.uploading ? t("composer.attachments.uploading") : formatSize(a.size)}
                title={a.name}
                onRemove={() => onRemove(a.id)}
                leading={
                  <button
                    type="button"
                    onClick={() => {
                      const image = previewImage(a.path, a.name);
                      const src = image?.src ?? a.previewUrl;
                      if (src) setPreview(image ?? { src, name: a.name });
                    }}
                    disabled={!attachmentImageUrl(a.path) && !a.previewUrl}
                    aria-busy={a.uploading || undefined}
                    className="relative flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md bg-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-default"
                    aria-label={t("composer.attachments.previewAria", { name: a.name })}
                  >
                    <img
                      src={attachmentImageUrl(a.path) ?? a.previewUrl}
                      alt=""
                      loading="eager"
                      fetchPriority="high"
                      className="size-full object-cover"
                    />
                    {a.uploading && (
                      <span className="absolute inset-0 flex items-center justify-center bg-black/45 text-white">
                        <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                      </span>
                    )}
                  </button>
                }
              />
            ) : (
              <Chip
                key={a.id}
                kind="file"
                name={a.name}
                detail={formatSize(a.size)}
                title={a.path}
                onRemove={() => onRemove(a.id)}
                leading={<FileIcon size={14} className="text-ink-secondary" aria-hidden="true" />}
              />
            ),
          )}
        </div>
      )}
      {preview && <AttachmentPreviewDialog image={preview} onClose={() => setPreview(null)} />}
    </>
  );
}

/** One attachment as a compact chip: what it is, its name and size, and a
 * remove button that is always in sight (C12). */
function Chip({
  kind,
  name,
  detail,
  title,
  leading,
  action,
  onRemove,
}: {
  kind: "paste" | "image" | "file";
  name: string;
  detail: string;
  title: string;
  leading: React.ReactNode;
  action?: React.ReactNode;
  onRemove: () => void;
}) {
  return (
    <div
      title={title}
      data-attachment-chip={kind}
      className="flex h-9 max-w-[16rem] items-center gap-2 rounded-xl border border-hairline/40 bg-raised py-1 pe-1 ps-1.5 transition-colors hover:border-hairline"
    >
      <span className="flex size-7 shrink-0 items-center justify-center">{leading}</span>
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="truncate text-[12px] text-ink">{name}</span>
        <span className="truncate text-[10.5px] text-ink-tertiary">{detail}</span>
      </span>
      {action}
      <button
        type="button"
        onClick={onRemove}
        aria-label={t("composer.attachments.remove", { name })}
        title={t("composer.attachments.remove", { name })}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60"
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}
