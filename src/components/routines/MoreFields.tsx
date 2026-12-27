import { t } from "@/lib/i18n";
import { holdsOutside } from "../../../shared/routine-version";
import { AttachmentChips } from "./editor-pickers";
import { Choice } from "./form-parts";
import type { RoutineDraft } from "./routine-draft";
import type { FilePicker } from "./use-file-picker";

/** Where it runs and what goes along. Files stay on this computer, so they and
 * the cloud computer exclude each other. */
export function MoreFields({ draft, cloudReady, files, onChange }: {
  draft: RoutineDraft; cloudReady: boolean;
  /** The form's own, so that closing this line loses nothing. */
  files: FilePicker;
  onChange: (patch: Partial<RoutineDraft>) => void;
}) {
  if (draft.groupId !== null) return <p className="text-[12.5px] leading-relaxed text-ink-secondary">{t("routines.more.roomOnly")}</p>;
  if (holdsOutside(draft)) return <p className="text-[12.5px] leading-relaxed text-ink-secondary">{t("routines.more.fromApp")}</p>;
  const cloud = draft.runOn === "cloud";
  return <div className="space-y-4">
    {(cloud || cloudReady) && <div className="space-y-1.5">
      <Choice label={t("routines.more.where")} value={draft.runOn} options={[{ id: "maus", label: t("routines.more.usual") }, { id: "cloud", label: t("routines.more.cloud") }]}
        onChange={(runOn) => { if (runOn === "maus" || cloudReady) onChange({ runOn, ...(runOn === "cloud" ? { attachments: [] } : {}) }); }} />
      <p className="text-[11.5px] leading-relaxed text-ink-secondary">{t(cloud ? "routines.more.cloudHelp" : "routines.more.usualHelp")}</p>
    </div>}
    {!cloud && <div className="space-y-2">
      {files.input}
      <button type="button" onClick={files.open} disabled={files.busy} className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised disabled:opacity-50">{t(files.busy ? "routines.more.adding" : "routines.more.addFile")}</button>
      <AttachmentChips attachments={draft.attachments} onRemove={(id) => onChange({ attachments: draft.attachments.filter((file) => file.id !== id) })} />
      <p className="text-[11.5px] leading-relaxed text-ink-secondary">{t("routines.more.filesHelp")}</p>
      {files.notice && <p className="text-[11.5px] text-warning">{files.notice}</p>}
    </div>}
  </div>;
}
