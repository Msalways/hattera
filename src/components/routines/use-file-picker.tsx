import { useRef, useState } from "react";
import { pathForFile } from "@/components/ComposerAttachments";
import { imageAttachmentFromFile, intakeFiles } from "@/lib/composer-attachments";
import type { RoutineContextAttachment } from "@/lib/routines";
import { toContextAttachments } from "./calendar-model";

/** The hidden file input, and what became of the files chosen in it. */
export function useFilePicker(onFiles: (files: RoutineContextAttachment[]) => void) {
  const element = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const pick = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      const result = await intakeFiles(files, { allowImages: true, getPath: pathForFile, uploadImage: imageAttachmentFromFile });
      const added = toContextAttachments(result.attachments);
      if (added.length) onFiles(added);
      setNotice(result.notice ?? "");
    } finally {
      setBusy(false);
    }
  };
  return {
    busy, notice,
    open: () => element.current?.click(),
    input: <input ref={element} type="file" multiple className="hidden" onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void pick(files); }} />,
  };
}
export type FilePicker = ReturnType<typeof useFilePicker>;
