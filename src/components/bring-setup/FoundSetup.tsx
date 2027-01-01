// What was found in the person's agent tools, sorted, with a tick on each
// thing. Nothing is kept until they say so, and two rules that do not go
// together are theirs to decide first. Tool names come from the server.
import { useId, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import type { KeepBody } from "../../../shared/api/bring-setup";
import type { SetupAnswer, SetupFoundView, SetupMark, SetupNote, SetupRule, SetupScope, SetupSkill, SetupSource } from "../../../shared/bring-setup";

const SHOWN = 25;
type Entry = SetupRule | SetupSkill | SetupNote;
const titleOf = (entry: Entry) => "title" in entry ? entry.title : "name" in entry ? entry.name : entry.text;
const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const whereOf = (scope: SetupScope) => scope.kind === "project" ? t("bringSetup.onlyIn", { project: nameOf(scope.path) }) : t("bringSetup.everywhere");
const toolsOf = (sources: readonly SetupSource[]) => [...new Set(sources.map((source) => source.toolLabel))].join(", ");

function markText(mark: SetupMark): string {
  switch (mark.kind) {
    case "key-removed": return t("bringSetup.mark.key");
    case "names-gone": return t("bringSetup.mark.gone", { names: mark.names.join(", ") });
    case "files-left": return t("bringSetup.mark.files", { names: mark.names.join(", ") });
    case "warning": return t("bringSetup.mark.warning", { text: mark.text });
  }
}

function Row({ entry, on, onToggle }: { entry: Entry; on: boolean; onToggle: () => void }) {
  return (
    <li className="py-2">
      <label className="flex cursor-pointer items-start gap-2.5">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={on} onChange={onToggle} />
        <span className="min-w-0 flex-1">
          <span className="block whitespace-pre-wrap break-words text-[13px] text-ink">{titleOf(entry)}</span>
          {"description" in entry && <span className="block break-words text-[12px] text-ink-secondary">{entry.description}</span>}
          <span className="block text-[12px] text-ink-secondary">{toolsOf(entry.sources)} · {whereOf(entry.scope)}</span>
        </span>
      </label>
      {entry.marks.map((mark, index) => <p key={index} className="mt-1 break-words pl-[26px] text-[12px] text-warning">{markText(mark)}</p>)}
      {"text" in entry && titleOf(entry) !== entry.text && (
        <details className="mt-1 pl-[26px]">
          <summary className="cursor-pointer text-[12px] text-ink-secondary hover:text-ink">{t("bringSetup.read")}</summary>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-card p-2 font-mono text-[12px] text-ink">{entry.text}</pre>
        </details>
      )}
    </li>
  );
}

function Group({ title, hint, entries, off, onChange }: { title: string; hint: string; entries: readonly Entry[]; off: ReadonlySet<string>; onChange: (ids: string[], on: boolean) => void }) {
  const [all, setAll] = useState(false);
  const hintId = useId();
  if (!entries.length) return null;
  const on = entries.filter((entry) => !off.has(entry.id)).length;
  return (
    <section className="rounded-xl bg-inset px-3.5 py-3">
      <label className="flex cursor-pointer items-center gap-2.5">
        <input type="checkbox" className="size-4 shrink-0 accent-accent" aria-describedby={hintId} checked={on === entries.length} ref={(box) => { if (box) box.indeterminate = on > 0 && on < entries.length; }}
          onChange={() => onChange(entries.map((entry) => entry.id), on !== entries.length)} />
        <span className="flex-1 text-[14px] font-medium text-ink">{title}</span>
        <span className="text-[12px] text-ink-secondary">{t("bringSetup.ofCount", { count: on, total: entries.length })}</span>
      </label>
      <p id={hintId} className="mt-0.5 pl-[26px] text-[12px] text-ink-secondary">{hint}</p>
      <details className="mt-1.5">
        <summary className="cursor-pointer pl-[26px] text-[12px] text-ink-secondary hover:text-ink">{t("bringSetup.showEach")}</summary>
        <ul className="mt-1 divide-y divide-hairline/40">
          {(all ? entries : entries.slice(0, SHOWN)).map((entry) => <Row key={entry.id} entry={entry} on={!off.has(entry.id)} onToggle={() => onChange([entry.id], off.has(entry.id))} />)}
        </ul>
        {!all && entries.length > SHOWN && <button type="button" className="ui-button ui-button-sm mt-1" onClick={() => setAll(true)}>{t("bringSetup.showAll", { count: entries.length })}</button>}
      </details>
    </section>
  );
}

/** Two texts that do not go together, and which of them holds. */
export function Choice({ texts, sources, hint, children }: { texts: readonly [string, string]; sources?: readonly [string, string]; hint?: string; children: ReactNode }) {
  return (
    <div className="rounded-lg bg-inset p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {texts.map((text, index) => (
          <div key={index} className="min-w-0 rounded-lg bg-card p-2.5">
            <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-[13px] text-ink">{text}</p>
            {sources && <p className="mt-1 text-[12px] text-ink-secondary">{sources[index]}</p>}
          </div>
        ))}
      </div>
      {hint && <p className="mt-2 text-[12px] text-ink-secondary">{hint}</p>}
      <div className="mt-2 flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}
const ANSWERS = [["first", "bringSetup.keepFirst"], ["second", "bringSetup.keepSecond"], ["both", "bringSetup.keepBoth"]] as const;

export function FoundSetup({ found, busy, onLook, onKeep }: { found: SetupFoundView; busy: boolean; onLook: (projects: string[]) => void; onKeep: (body: KeepBody) => void }) {
  const { plan } = found;
  // What the person ticked or unticked holds over a second look, with more
  // folders in it: an entry keeps its id while its words stay the same.
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [answers, setAnswers] = useState<Record<string, SetupAnswer>>({});
  const included = found.projects.filter((project) => project.included).map((project) => project.path);
  const [projects, setProjects] = useState<ReadonlySet<string>>(() => new Set(included));
  const entries = [...plan.rules, ...plan.skills, ...plan.notes];
  // What was offered before and left out is shown, and not ticked.
  const before = new Set(found.offeredBefore);
  const off = new Set(entries.flatMap(({ id }) => chosen.get(id) ?? !before.has(id) ? [] : [id]));
  const change = (ids: string[], on: boolean) => setChosen((held) => new Map([...held, ...ids.map((id) => [id, on] as const)]));
  const accepted = entries.filter((entry) => !off.has(entry.id)).map((entry) => entry.id);
  const questions = plan.questions.filter((question) => question.between.every((id) => !off.has(id)));
  const open = questions.filter((question) => !answers[question.id]).length;
  // The side that does not hold is not brought in; where it is a line of a
  // skill, the skill still is.
  const dropped = new Set(questions.flatMap((question) => {
    const answer = answers[question.id];
    const id = answer === "first" ? question.between[1] : answer === "second" ? question.between[0] : "";
    return plan.rules.some((rule) => rule.id === id) ? [id] : [];
  }));
  const otherProjects = projects.size !== included.length || included.some((path) => !projects.has(path));
  const problems = found.tools.flatMap((tool) => tool.problems.map((problem) => `${tool.label}: ${problem.path}`));
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] text-ink-secondary">{found.tools.length ? t("bringSetup.foundIn", { tools: found.tools.map((tool) => tool.label).join(", ") }) : t("bringSetup.foundNothing")}</p>
      <Group title={t("bringSetup.rules")} hint={t("bringSetup.rulesHint")} entries={plan.rules} off={off} onChange={change} />
      <Group title={t("bringSetup.skills")} hint={t("bringSetup.skillsHint")} entries={plan.skills} off={off} onChange={change} />
      <Group title={t("bringSetup.notes")} hint={t("bringSetup.notesHint")} entries={plan.notes} off={off} onChange={change} />
      {found.projects.length > 0 && (
        <details className="rounded-xl bg-inset px-3.5 py-3">
          <summary className="cursor-pointer text-[14px] font-medium text-ink">{t("bringSetup.projects", { count: found.projects.length })}</summary>
          <p className="mt-1 text-[12px] text-ink-secondary">{t("bringSetup.projectsHint")}</p>
          <div className="mt-2 max-h-56 overflow-y-auto">
            {found.projects.map((project) => (
              <label key={project.path} className="flex cursor-pointer items-center gap-2.5 py-1 text-[13px] text-ink" title={project.path}>
                <input type="checkbox" className="size-4 shrink-0 accent-accent" checked={projects.has(project.path)}
                  onChange={() => setProjects((held) => { const next = new Set(held); if (!next.delete(project.path)) next.add(project.path); return next; })} />
                <span className="shrink-0">{project.name}</span>
                <span className="min-w-0 truncate text-[12px] text-ink-secondary">{project.path}</span>
              </label>
            ))}
          </div>
          <button type="button" className="ui-button ui-button-md mt-2" disabled={busy || !otherProjects} onClick={() => onLook([...projects])}>{t("bringSetup.lookInProjects")}</button>
        </details>
      )}
      {questions.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-[14px] font-medium text-ink">{t("bringSetup.questions")}</h3>
          {questions.map((question) => (
            <Choice key={question.id} texts={question.texts} sources={[toolsOf(question.sources[0]), toolsOf(question.sources[1])]}>
              {ANSWERS.map(([answer, label]) => (
                <button key={answer} type="button" aria-pressed={answers[question.id] === answer} className={`ui-button ui-button-sm ${answers[question.id] === answer ? "ui-button-primary" : ""}`}
                  onClick={() => setAnswers((held) => ({ ...held, [question.id]: answer }))}>{t(label)}</button>
              ))}
            </Choice>
          ))}
        </section>
      )}
      {(plan.leftOut.length > 0 || problems.length > 0) && (
        <details className="px-1">
          <summary className="cursor-pointer text-[13px] text-ink-secondary hover:text-ink">{t("bringSetup.leftOut", { count: plan.leftOut.length + problems.length })}</summary>
          <ul className="mt-1 max-h-56 overflow-y-auto text-[12px] text-ink-secondary">
            {plan.leftOut.map((entry) => <li key={entry.id} className="break-words py-1"><span className="text-ink">{entry.text || entry.title}</span> · {t(`bringSetup.why.${entry.reason}`)} · {toolsOf(entry.sources)}</li>)}
            {problems.map((problem) => <li key={problem} className="break-words py-1">{problem} · {t("bringSetup.why.unread")}</li>)}
          </ul>
        </details>
      )}
      <div>
        <button type="button" data-primary="" className="ui-button ui-button-primary" disabled={busy || accepted.length === 0 || open > 0} onClick={() => onKeep({ projects: included, accepted, answers })}>
          {busy ? t("bringSetup.working") : t("bringSetup.keep", { count: accepted.length - dropped.size })}
        </button>
        {open > 0 && <p className="mt-1.5 text-[12px] text-ink-secondary">{t("bringSetup.decideFirst")}</p>}
        <p className="mt-1.5 text-[12px] text-ink-secondary">{t("bringSetup.safe")}</p>
      </div>
    </div>
  );
}
