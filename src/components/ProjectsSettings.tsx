// P2-17: the owner's projects, on the Model routing page while the spine
// runs (projects live in hattera.db). A plain list and a register form: each
// component is a git repository on this machine, named by its git dir
// (`.git`, or `.pgit`); the folder path is this machine's registry entry,
// never part of the project record. Commands are shown, and edited through
// the API for now.
import { useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { projectRoutes } from "../../shared/api/projects";
import type { NewProject, ProjectsResponse, ProjectView } from "../../shared/projects";
import { useServerResource } from "@/state/server-cache";
import { errorText } from "./ModelPoolSettings";
import { Card } from "./SettingsPrimitives";

const INPUT = "w-full rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-[12px] text-ink disabled:opacity-50";
const loadProjects = () => request(projectRoutes.list);

interface Draft {
  name: string;
  path: string;
  gitDirName: string;
  defaultBranch: string;
  integrationBranch: string;
  commitName: string;
  commitEmail: string;
}

const EMPTY: Draft = { name: "", path: "", gitDirName: ".git", defaultBranch: "main", integrationBranch: "", commitName: "", commitEmail: "" };

/** The register request for one-component projects, the common case. */
export function draftToProject(draft: Draft): NewProject {
  const identity = draft.commitName.trim() && draft.commitEmail.trim() ? { name: draft.commitName.trim(), email: draft.commitEmail.trim() } : null;
  return {
    name: draft.name.trim(),
    components: [{
      componentId: "app",
      path: draft.path.trim(),
      gitDirName: draft.gitDirName.trim(),
      defaultBranch: draft.defaultBranch.trim(),
      integrationBranch: draft.integrationBranch.trim() || null,
      commitIdentity: identity,
    }],
  };
}

function ProjectRow({ project, busy, onRemove }: { project: ProjectView; busy: boolean; onRemove: () => void }) {
  return (
    <li data-project={project.id} className="rounded-lg bg-inset px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[13px] font-medium text-ink">{project.name}</div>
        <button type="button" className="ui-button ui-button-sm rounded-lg" disabled={busy} onClick={onRemove}>{t("settings.projects.remove")}</button>
      </div>
      <ul className="mt-1 space-y-1">
        {project.components.map((component) => (
          <li key={component.componentId} className="text-[12px] text-ink-secondary">
            <div className="font-mono text-ink">{component.path ?? t("settings.projects.notOnThisMachine")}</div>
            <div>
              {t("settings.projects.componentLine", { gitDir: component.gitDirName, branch: component.defaultBranch })}
              {component.integrationBranch ? ` · ${t("settings.projects.integration", { branch: component.integrationBranch })}` : ""}
            </div>
            <div>
              {component.commitIdentity
                ? t("settings.projects.identity", { name: component.commitIdentity.name, email: component.commitIdentity.email })
                : t("settings.projects.noIdentity")}
            </div>
            {component.commands.length > 0 && (
              <div className="font-mono">{component.commands.map((command) => `${command.kind}: ${command.cmd.join(" ")}`).join(" · ")}</div>
            )}
          </li>
        ))}
      </ul>
    </li>
  );
}

export function ProjectsSettings() {
  const read = useServerResource<ProjectsResponse>("projects", loadProjects);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (action: () => Promise<ProjectsResponse>, after?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      read.set(await action());
      after?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const field = (key: keyof Draft, label: string, placeholder?: string) => (
    <label className="block text-[12px] text-ink-secondary">
      {label}
      <input value={draft[key]} disabled={busy} placeholder={placeholder} aria-label={label} className={INPUT}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} />
    </label>
  );
  const projects = read.data?.projects ?? [];
  const ready = draft.name.trim() && draft.path.trim() && draft.gitDirName.trim() && draft.defaultBranch.trim();
  return (
    <Card title={t("settings.projects.title")} subtitle={t("settings.projects.subtitle")}>
      {read.status === "error" && <p role="alert" className="text-[12px] text-danger">{errorText(read.error)}</p>}
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      {projects.length === 0
        ? <p className="text-[12px] text-ink-secondary">{t("settings.projects.none")}</p>
        : (
          <ul className="space-y-2">
            {projects.map((project) => (
              <ProjectRow key={project.id} project={project} busy={busy}
                onRemove={() => void run(() => request(projectRoutes.remove, { params: { projectId: project.id } }))} />
            ))}
          </ul>
        )}
      <form className="mt-4 grid gap-2 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => ({ projects: (await request(projectRoutes.register, { body: draftToProject(draft) })).projects }), () => setDraft(EMPTY));
        }}>
        {field("name", t("settings.projects.name"))}
        {field("path", t("settings.projects.path"), t("settings.projects.pathPlaceholder"))}
        {field("gitDirName", t("settings.projects.gitDir"))}
        {field("defaultBranch", t("settings.projects.defaultBranch"))}
        {field("integrationBranch", t("settings.projects.integrationBranch"))}
        <div />
        {field("commitName", t("settings.projects.commitName"))}
        {field("commitEmail", t("settings.projects.commitEmail"))}
        <p className="text-[11px] text-ink-secondary sm:col-span-2">{t("settings.projects.identityHint")}</p>
        <div className="sm:col-span-2">
          <button type="submit" className="ui-button ui-button-sm rounded-lg" disabled={busy || !ready}>{t("settings.projects.register")}</button>
        </div>
      </form>
    </Card>
  );
}
