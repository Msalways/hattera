// Bring your setup: what the person already has in their other agent tools,
// brought into Hattera, said clearer, or taken out again. In Settings, and in
// the welcome's providers step for someone who starts with one.
import { useEffect, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { Card } from "@/components/SettingsPrimitives";
import { bringSetupRoutes, type KeepBody } from "../../../shared/api/bring-setup";
import type { SetupFoundView, SetupImportView, SetupKeepResult, SetupState, SetupUndoResult } from "../../../shared/bring-setup";
import { FoundSetup } from "./FoundSetup";
import { Rewording } from "./Rewording";

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

function useAct() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, act };
}

/** What was kept, and by name what was not. */
function Kept({ report }: { report: SetupKeepResult }) {
  return (
    <div role="status" className="text-[13px] leading-relaxed text-ink">
      <p>{t("bringSetup.kept", { rules: report.rules, skills: report.skills, notes: report.notes })}</p>
      {report.changed > 0 && <p className="text-warning">{t("bringSetup.changedMeanwhile", { count: report.changed })}</p>}
      {report.failed.map((one, index) => <p key={index} className="break-words text-warning">{one.title}: {one.why}</p>)}
    </div>
  );
}

function Import({ one, state, open, onOpen, onState }: { one: SetupImportView; state: SetupState; open: boolean; onOpen: () => void; onState: (state: SetupState, undone?: SetupUndoResult) => void }) {
  const [sure, setSure] = useState(false);
  const { busy, error, act } = useAct();
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-[13px] text-ink">
          {new Date(one.at).toLocaleString()}
          <span className="block text-[12px] text-ink-secondary">{one.state === "keeping" ? t("bringSetup.halfWay") : t("bringSetup.holds", { rules: one.rules, skills: one.skills, reworded: one.reworded })}</span>
        </span>
        {one.state === "kept" && <button type="button" aria-expanded={open} className="ui-button ui-button-md" onClick={onOpen}>{t("bringSetup.clearer")}</button>}
        {sure ? (<>
          <button type="button" className="ui-button ui-button-md text-danger" disabled={busy} onClick={() => void act(async () => {
            const undone = await request(bringSetupRoutes.undo, { params: { id: one.id } });
            onState(await request(bringSetupRoutes.state), undone);
          })}>{t("bringSetup.undoSure")}</button>
          <button type="button" className="ui-button ui-button-md" onClick={() => setSure(false)}>{t("bringSetup.undoNo")}</button>
        </>) : <button type="button" className="ui-button ui-button-md" onClick={() => setSure(true)}>{t("bringSetup.undo")}</button>}
      </div>
      {error && <p role="alert" className="mt-1 text-[13px] text-danger">{error}</p>}
      {open && <div className="mt-3"><Rewording importId={one.id} state={state} onState={onState} /></div>}
    </li>
  );
}

export function BringSetup() {
  const [state, setState] = useState<SetupState | null>(null);
  const [found, setFound] = useState<SetupFoundView | null>(null);
  const [report, setReport] = useState<SetupKeepResult | null>(null);
  const [undone, setUndone] = useState<SetupUndoResult | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const { busy, error, setError, act } = useAct();
  useEffect(() => {
    let left = false;
    request(bringSetupRoutes.state).then((next) => {
      if (left) return;
      setState(next);
      if (next.run && next.imports.some((one) => one.id === next.run!.importId)) setOpen(next.run.importId);
    }, (cause: unknown) => { if (!left) setError(messageOf(cause)); });
    return () => { left = true; };
  }, [setError]);
  const look = (projects: string[]) => void act(async () => {
    setReport(null);
    setUndone(null);
    setFound(await request(bringSetupRoutes.look, { body: { projects } }));
  });
  const keep = (body: KeepBody) => void act(async () => {
    const made = await request(bringSetupRoutes.keep, { body });
    setReport(made);
    setFound(null);
    setState(await request(bringSetupRoutes.state));
    setOpen(made.importId);
  });
  return (
    <div className="flex flex-col gap-4">
      <Card title={t("bringSetup.title")} subtitle={t("bringSetup.body")}>
        {found ? <FoundSetup key={found.projects.filter((project) => project.included).map((project) => project.path).join("\n")} found={found} busy={busy} onLook={look} onKeep={keep} />
          : <button type="button" className="ui-button ui-button-primary" disabled={busy || !state} onClick={() => look([])}>{busy ? t("bringSetup.looking") : t("bringSetup.look")}</button>}
        {error && <p role="alert" className="mt-2 text-[13px] text-danger">{error}</p>}
        {report && <div className="mt-3"><Kept report={report} /></div>}
        {undone && <div role="status" className="mt-3 text-[13px] text-ink">
          <p>{t("bringSetup.undone", { count: undone.removed })}</p>
          {undone.stayed.map((one, index) => <p key={index} className="break-words text-warning">{one.title}: {one.why}</p>)}
        </div>}
      </Card>
      {state && state.imports.length > 0 && (
        <Card title={t("bringSetup.broughtIn")}>
          <ul className="-my-3 divide-y divide-hairline/40">
            {state.imports.map((one) => <Import key={one.id} one={one} state={state} open={open === one.id} onOpen={() => setOpen(open === one.id ? null : one.id)}
              onState={(next, taken) => { setState(next); if (taken) { setUndone(taken); setReport(null); setFound(null); } }} />)}
          </ul>
        </Card>
      )}
    </div>
  );
}

/** In the welcome: a quiet look, and one line when there is something to
 * bring. Settings says what went wrong; here the person just goes on. */
export function useSetupToBring(wanted: boolean): SetupFoundView | null {
  const [found, setFound] = useState<SetupFoundView | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let left = false;
    void (async () => {
      const state = await request(bringSetupRoutes.state);
      if (left || state.imports.length) return;
      const seen = await request(bringSetupRoutes.look, { body: { projects: [] } });
      if (!left && seen.plan.rules.length + seen.plan.skills.length + seen.plan.notes.length > 0) setFound(seen);
    })().catch(() => {});
    return () => { left = true; };
  }, [wanted]);
  return found;
}

/** The welcome's own way through it: take it, and say it clearer if wanted. */
export function BringSetupFirst({ found: first, onDone }: { found: SetupFoundView; onDone: (kept: boolean) => void }) {
  const [found, setFound] = useState(first);
  const [kept, setKept] = useState<{ report: SetupKeepResult; state: SetupState } | null>(null);
  const [clearer, setClearer] = useState(false);
  const { busy, error, act } = useAct();
  return (
    <div className="mt-3 flex flex-col gap-3">
      {kept ? (<>
        <Kept report={kept.report} />
        {clearer ? <Rewording importId={kept.report.importId} state={kept.state} onState={(state) => setKept({ ...kept, state })} />
          : <p className="text-[13px] leading-relaxed text-ink-secondary">{t("bringSetup.firstClearer")} <button type="button" className="font-medium text-accent hover:underline" onClick={() => setClearer(true)}>{t("bringSetup.clearer")}</button></p>}
      </>) : <FoundSetup key={found.projects.filter((project) => project.included).map((project) => project.path).join("\n")} found={found} busy={busy}
        onLook={(projects) => void act(async () => setFound(await request(bringSetupRoutes.look, { body: { projects } })))}
        onKeep={(body) => void act(async () => {
          const report = await request(bringSetupRoutes.keep, { body });
          setKept({ report, state: await request(bringSetupRoutes.state) });
        })} />}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      <button type="button" className="ui-button self-start" disabled={busy} onClick={() => onDone(kept !== null)}>{kept ? t("onboarding.continue") : t("onboarding.back")}</button>
    </div>
  );
}
