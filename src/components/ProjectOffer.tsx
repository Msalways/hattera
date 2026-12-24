// When the owner sets a bot's working folder or a new chat's folder, and that
// folder is in a git repository Hattera does not know as a project, offer to
// register it, so what the bots learn about it is kept with the project
// instead of the owner's personal memory. The owner confirms; nothing is
// registered on its own. Projects live in hattera.db, so with the routing
// spine off (409) or for a session that may not read projects (403) the
// offer stays hidden.
import { useEffect, useState } from "react";
import { GitBranch } from "lucide-react";

import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { projectRoutes } from "../../shared/api/projects";
import type { DetectedRepository, NewProject } from "../../shared/projects";

/** The project a confirmed offer registers: one component named after the
 * repository's folder, on its HEAD branch. */
export function offerToProject(repository: DetectedRepository & { branch: string }): NewProject {
  const folderName = repository.root.split(/[\\/]/).filter(Boolean).pop() ?? "project";
  const slug = folderName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40).replace(/-+$/, "");
  return {
    name: folderName,
    components: [{ componentId: slug || "app", path: repository.root, gitDirName: repository.gitDirName, defaultBranch: repository.branch }],
  };
}

type OfferState =
  | { kind: "none" }
  | { kind: "offer"; repository: DetectedRepository & { branch: string } }
  | { kind: "saving"; repository: DetectedRepository & { branch: string } }
  | { kind: "done"; name: string };

export function ProjectOffer({ folder, delayMs = 400 }: { folder: string | null | undefined; delayMs?: number }) {
  const [state, setState] = useState<OfferState>({ kind: "none" });
  const [error, setError] = useState<string | null>(null);
  const asked = folder?.trim() ?? "";

  useEffect(() => {
    setState({ kind: "none" });
    setError(null);
    if (!asked) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      request(projectRoutes.detect, { query: { folder: asked }, signal: controller.signal })
        .then(({ repository, registered }) => {
          if (controller.signal.aborted) return;
          // A detached HEAD names no branch to register as the default.
          if (repository && repository.branch && !registered) setState({ kind: "offer", repository: { ...repository, branch: repository.branch } });
        })
        // Not a folder yet (typing), the spine off, or no right to read
        // projects: there is nothing to offer.
        .catch(() => undefined);
    }, delayMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [asked, delayMs]);

  if (state.kind === "none") return null;
  if (state.kind === "done") {
    return <p role="status" className="mt-2 text-[12px] text-ink-secondary">{t("projects.offer.done", { name: state.name })}</p>;
  }
  const { repository } = state;
  const register = async () => {
    setState({ kind: "saving", repository });
    setError(null);
    const project = offerToProject(repository);
    try {
      await request(projectRoutes.register, { body: project });
      setState({ kind: "done", name: project.name });
    } catch (failure) {
      setState({ kind: "offer", repository });
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <div className="mt-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[12px] text-ink-secondary" data-project-offer>
      <div className="flex items-start gap-2">
        <GitBranch size={14} className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <p>{t(repository.hasCommits ? "projects.offer.text" : "projects.offer.textNoCommits", { branch: repository.branch })}</p>
          <p className="mt-0.5 truncate font-mono text-[11.5px]" title={repository.root}>{repository.root}</p>
        </div>
        <button type="button" onClick={() => void register()} disabled={state.kind === "saving"}
          className="shrink-0 rounded-md bg-control px-2.5 py-1 text-[12px] text-ink hover:bg-raised-hover disabled:opacity-50">
          {t(state.kind === "saving" ? "projects.offer.registering" : "projects.offer.register")}
        </button>
      </div>
      {error && <p role="alert" className="mt-1 text-danger">{error}</p>}
    </div>
  );
}
