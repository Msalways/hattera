// The latest try as the project page may show it: only what it says about
// the commands the component has now. The try itself is kept in memory as it
// ran (try-commands.ts); an edit or a removal since leaves it naming
// commands nobody has, which read as the state of the project.
//
// Which command still stands for a result is the project store's to say: it
// marks a saved command with its try (`lastTry`), and drops the mark when
// the command, the default branch or the repository changes. So a command
// removed and added again is untried here too, as its row says.
import type { ComponentTry, ProjectCommandView, TriedCommand } from "../../shared/projects.ts";

/** The try with the results of commands still saved as it ran them, or null
 * when none is. */
export function tryOfSaved(latest: ComponentTry | null, commands: readonly ProjectCommandView[]): ComponentTry | null {
  if (latest?.state !== "finished") return latest;
  // A result names its command by kind and text, without the folder, so two
  // may read alike. Alike and not all saved, there is no telling which one a
  // result is about: none is shown, and each command's row has its outcome.
  const alike = (kind: string, text: string, outcome: string, exitCode: number | null) => JSON.stringify([kind, text, outcome, outcome === "failed" ? exitCode : null]);
  const keyOf = (tried: TriedCommand) => alike(tried.kind, tried.command, tried.outcome, tried.exitCode);
  const count = (keys: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  };
  const saved = count(commands.flatMap(({ kind, cmd, lastTry }) => (lastTry?.at === latest.finishedAt ? [alike(kind, cmd.join(" "), lastTry.outcome, lastTry.exitCode ?? null)] : [])));
  const ran = count(latest.commands.map(keyOf));
  const shown = latest.commands.filter((tried) => saved.get(keyOf(tried)) === ran.get(keyOf(tried)));
  return shown.length ? { ...latest, commands: shown } : null;
}
