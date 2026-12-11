import { useEffect, useRef, useState } from "react";
import { track } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { withRetryHint } from "@/lib/retry-hint";
import { useTeamsApi } from "@/state/store";
import { BotPickerList } from "./BotPickerList";
import { DialogField, SharedDialog, dialogControlClass } from "./SharedDialog";
import { useAppSelector, shallowEqual } from "@/state/app-store";

/** Pick members and an optional team, then create. The team is chosen from the
 * existing ones; typed text never creates one. A group stores its team by the
 * team's name (the app has no team ids), so a rename elsewhere is applied by
 * the server to the groups that carry it. The dialog stays open, with every
 * entry kept, until the server accepts the group. */
export function NewRoomDialog({ onClose }: { onClose: () => void }) {
  const state = useAppSelector((store) => ({ bots: store.bots, groups: store.groups, sections: store.sections, sectionsStatus: store.sectionsStatus }), shallowEqual);
  const { refreshSections, createGroup } = useTeamsApi();
  const [name, setName] = useState("");
  const [section, setSection] = useState("");
  const [teamFilter, setTeamFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const membersRef = useRef<HTMLDivElement>(null);
  const failureRef = useRef<HTMLParagraphElement>(null);
  const alive = useRef(true);
  // StrictMode runs this cleanup once and then the effect again, so the flag is re-armed on every run.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // The team list is requested when the dialog opens unless the app already has it.
  const teamsStatus = state.sectionsStatus;
  useEffect(() => { if (teamsStatus === "idle") void refreshSections(); }, [teamsStatus, refreshSections]);

  const bots = state.bots.filter((b) => !b.hidden);
  const loadingTeams = teamsStatus === "idle" || teamsStatus === "loading";
  const teamsFailed = teamsStatus === "error";
  const teams = [...new Set([
    ...(state.sections ?? []),
    ...state.bots.filter((b) => !b.hidden && b.section).map((b) => b.section!),
    ...state.groups.filter((g) => g.section).map((g) => g.section!),
  ])].sort((left, right) => left.localeCompare(right));
  const longList = teams.length > 8;
  const shownTeams = teams.filter((team) => !teamFilter.trim() || team.toLowerCase().includes(teamFilter.trim().toLowerCase()) || team === section);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const membersError = submitted && !picked.size ? t("sidebar.newChannel.membersRequired") : null;
  const create = async () => {
    if (pending) return;
    if (!picked.size) {
      setSubmitted(true);
      // Focus the field that is wrong, so the untouched name field is not left looking selected.
      membersRef.current?.focus();
      return;
    }
    setPending(true);
    setFailure(null);
    const result = await createGroup({ memberIds: [...picked], name: name.trim() || undefined, section: section || undefined });
    if (!alive.current) return;
    if (result.ok) {
      track("room_created", { members: picked.size, context: Boolean(section) });
      onClose();
      return;
    }
    setPending(false);
    setFailure(t("sidebar.newChannel.createFailed", { message: withRetryHint(result.error) }));
    // Announce and focus the error summary, with every entry still in place.
    queueMicrotask(() => failureRef.current?.focus());
  };
  const teamHelp = loadingTeams ? t("sidebar.newChannel.teamsLoading") : teamsFailed ? undefined : teams.length ? undefined : t("sidebar.newChannel.teamsEmpty");
  return (
    <SharedDialog title={t("sidebar.newChannel.title")} onClose={onClose} onSubmit={() => void create()} testId="new-room-dialog" busy={pending}
      primary={{ label: pending ? t("sidebar.newChannel.creating") : t("sidebar.newChannel.create") }}>
      <DialogField label={t("sidebar.newChannel.nameLabel")} help={t("sidebar.newChannel.nameHelp")}>
        {(field) => <input {...field} maxLength={100} value={name} autoComplete="off" disabled={pending} onChange={(e) => setName(e.target.value)} className={dialogControlClass(false)} />}
      </DialogField>
      <DialogField label={t("sidebar.newChannel.teamLabel")} help={teamHelp}>
        {(field) => <>
          {longList && <input type="search" value={teamFilter} onChange={(e) => setTeamFilter(e.target.value)} aria-label={t("sidebar.newChannel.teamSearch")}
            placeholder={t("sidebar.newChannel.teamSearch")} className={cn(dialogControlClass(false), "mb-2")} />}
          <select {...field} value={section} disabled={loadingTeams || pending} onChange={(e) => setSection(e.target.value)} className={dialogControlClass(false)}>
            <option value="">{t("sidebar.newChannel.noTeam")}</option>
            {shownTeams.map((team) => <option key={team} value={team}>{team}</option>)}
          </select>
          {teamsFailed && <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-danger">
            <span>{t("sidebar.newChannel.teamsFailed")}</span>
            <button type="button" onClick={() => void refreshSections()}
              className="min-h-11 rounded-lg px-3 text-[13px] font-medium text-ink underline hover:bg-raised sm:min-h-9">{t("sidebar.newChannel.teamsRetry")}</button>
          </div>}
        </>}
      </DialogField>
      <DialogField label={t("sidebar.newChannel.membersLabel")} error={membersError}
        help={picked.size ? t(picked.size === 1 ? "sidebar.newChannel.membersOne" : "sidebar.newChannel.membersMany", { count: picked.size }) : undefined}>
        {(field) => <div ref={membersRef} tabIndex={-1} className="outline-none" id={field.id} role="group" aria-label={t("sidebar.newChannel.membersLabel")} aria-describedby={field["aria-describedby"]}>
          <BotPickerList bots={bots} picked={picked} onToggle={pending ? () => {} : toggle} emptyHint={t("sidebar.newChannel.emptyHint")} />
        </div>}
      </DialogField>
      {failure && <p ref={failureRef} tabIndex={-1} role="alert" className="mt-1 text-[13px] text-danger outline-none">{failure}</p>}
    </SharedDialog>
  );
}
