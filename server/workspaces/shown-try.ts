// The latest try as the project page may show it: only what it says about
// the commands the component has now. The try itself is kept in memory as it
// ran (try-commands.ts); an edit or a removal since leaves it naming
// commands nobody has, which read as the state of the project.
//
// Which command still stands for a result is the project store's to say: it
// marks a saved command with its try (`lastTry`), and drops the mark when
// the command, the default branch or the repository changes. So a command
// removed and added again is untried here too, as its row says.
import type { ComponentTry, ProjectCommandView } from "../../shared/projects.ts";
import { runsTheSame } from "./projects.ts";

/** The try with the results of commands still saved as it ran them, or null
 * when none is. */
export function tryOfSaved(latest: ComponentTry | null, commands: readonly ProjectCommandView[]): ComponentTry | null {
  if (latest?.state !== "finished") return latest;
  const shown = latest.commands.filter((tried) => commands.some((saved) => saved.lastTry?.at === latest.finishedAt && runsTheSame(saved, tried)));
  return shown.length ? { ...latest, commands: shown } : null;
}
