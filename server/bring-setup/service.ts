// Bring your setup, piece 7: the steps as one thing the routes talk to. Look,
// keep, take back, and the one rewrite that may run at a time. What is shown
// is looked up again when it is kept: an entry whose words changed in between
// has another id, and is named instead of kept in words nobody saw.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { listLibrarySkills, readLibrarySkillFile, readSkillLibraryIndex } from "../skill-library.ts";
import { parseSkillMd } from "../../shared/skill-md.ts";
import type { RewriteChoice, RewriteModel, RewriteOffer, RewriteRun, SetupAnswer, SetupFoundView, SetupImportView, SetupKeepResult, SetupPlan, SetupState, SetupUndoResult, SetupWordsResult } from "../../shared/bring-setup.ts";
import { findSetup } from "./find.ts";
import type { FoundSetup } from "./found.ts";
import { keepSetup, keptNotes, readImports, seenBefore, undoSetup, type KeepDeps } from "./keep.ts";
import { answered, planSetup, skillHash } from "./plan.ts";
import { keptPieces, rewordSetup, type KeptPiece, type PieceChange } from "./reword.ts";
import { callsFor, rewriteSetup } from "./rewrite.ts";
import type { RuleHome } from "./rule-homes.ts";

const PREVIEW = 1_200;

/** A refusal in words for the person, with the status a route answers. */
export class SetupError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SetupServiceDeps {
  dataDir: string;
  libraryRoot: string;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Folders Hattera knows itself. */
  projects(): { name: string; folders: readonly string[] }[];
  /** Where a new rule goes now, and every home there is. */
  rules(): { now: RuleHome; all: readonly RuleHome[] };
  /** Skills were kept: bots must be able to see the library. */
  skillsKept(): void;
  /** The models that can answer a plain text call now. */
  models(): Promise<RewriteModel[]>;
  /** One call, booked; throws when it may not or cannot be made. */
  ask(choice: RewriteChoice, prompt: string, signal: AbortSignal): Promise<string>;
  log(line: string): void;
  now?: () => number;
}

const runSchema = z.custom<RewriteRun>((value) => typeof value === "object" && value !== null && "importId" in value && "state" in value);

export function createSetupService(deps: SetupServiceDeps) {
  const now = deps.now ?? Date.now;
  const keepDeps = (): KeepDeps => {
    const { now: rules, all } = deps.rules();
    return { dataDir: deps.dataDir, libraryRoot: deps.libraryRoot, rules, homes: all, now };
  };
  let live: { run: RewriteRun; stop: AbortController } | null = null;
  let busy: Promise<unknown> = Promise.resolve();
  /** One change at a time: a keep and an undo share the same files. */
  const inTurn = <T>(work: () => Promise<T> | T): Promise<T> => {
    const next = busy.then(work, work);
    busy = next.catch(() => undefined);
    return next;
  };

  const runPath = join(deps.dataDir, "bring-setup", "rewrite.json");
  const saveRun = (run: RewriteRun) => {
    mkdirSync(join(deps.dataDir, "bring-setup"), { recursive: true, mode: 0o700 });
    writeFileAtomic(runPath, `${JSON.stringify(run)}\n`, { mode: 0o600 });
  };
  const lastRun = (): RewriteRun | null => {
    if (live) return live.run;
    if (!existsSync(runPath)) return null;
    let run: RewriteRun;
    try {
      run = runSchema.parse(JSON.parse(readFileSync(runPath, "utf8")));
    } catch (error) {
      deps.log(`[bring-setup] the last rewrite cannot be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    return run.state === "running" ? { ...run, state: "stopped", why: "Hattera was closed while it ran" } : run;
  };

  const heldSkills = () => {
    const index = readSkillLibraryIndex(deps.libraryRoot);
    return new Map(listLibrarySkills(deps.libraryRoot).map(({ name }) => {
      const parsed = parseSkillMd(readLibrarySkillFile(name, deps.libraryRoot) ?? "");
      return [name, "error" in parsed ? "" : skillHash(parsed.body, index[name]?.files ?? [])] as const;
    }));
  };
  const look = async (wanted: readonly string[]): Promise<{ found: FoundSetup; plan: SetupPlan; projects: SetupFoundView["projects"]; offeredBefore: string[] }> => {
    const options = { env: deps.env, home: deps.home };
    const named = new Map(deps.projects().flatMap(({ name, folders }) => folders.map((folder) => [resolve(folder), name] as const)));
    const first = await findSetup({ ...options, projects: [] });
    const known = [...new Set([...first.projects, ...[...named.keys()].filter((path) => existsSync(path))])].sort();
    // Only folders that were offered: the browser does not choose what is read.
    const projects = known.filter((path) => wanted.includes(path));
    const found = projects.length ? await findSetup({ ...options, projects }) : first;
    const imports = readImports(deps.dataDir).filter((one) => one.state === "kept");
    const keeping = keepDeps();
    // In the person's own words, also where a rewrite took their place.
    const kept = imports.flatMap((one) => keptPieces(keeping, one.id)).filter((piece) => piece.kind !== "description").map(({ text, scope }) => ({ text, scope }));
    const plan = planSetup(found, { home: deps.home, held: [...keeping.rules.held(), ...kept], heldSkills: heldSkills(), heldIds: new Set(imports.flatMap((one) => one.steps.map((step) => step.entry))), heldNotes: imports.flatMap((one) => keptNotes(keeping, one)) });
    const seen = seenBefore(found, imports);
    const offeredBefore = [...plan.rules, ...plan.skills, ...plan.notes].filter((entry) => entry.sources.every((source) => seen.has(source.path))).map((entry) => entry.id);
    return { found, plan, offeredBefore, projects: known.map((path) => ({ path, name: named.get(path) ?? basename(path), included: projects.includes(path) })) };
  };

  const importOf = (id: string) => {
    const one = readImports(deps.dataDir).find((held) => held.id === id);
    if (!one || one.state === "undone") throw new SetupError(404, "this import is not kept any more");
    return one;
  };
  const current = (id: string): KeptPiece[] => {
    importOf(id);
    return keptPieces(keepDeps(), id);
  };
  const toRewrite = (pieces: readonly KeptPiece[], descriptions: boolean) => pieces.filter((piece) => piece.now !== null && (descriptions || piece.kind !== "description"));

  const state = (): SetupState => ({
    imports: readImports(deps.dataDir).flatMap((one): SetupImportView[] => one.state === "undone" ? [] : [{
      id: one.id, at: one.at, state: one.state, rules: one.steps.filter((step) => step.kind === "rule" && !step.out).length, skills: one.steps.filter((step) => step.kind === "skill").length,
      reworded: one.steps.reduce((sum, step) => sum + (step.kind === "rule" ? (step.original ? 1 : 0) : Object.values(step.words ?? {}).filter((text) => text !== null).length), 0),
    }]).reverse(),
    run: lastRun(),
  });

  return {
    state,
    async look(projects: readonly string[]): Promise<SetupFoundView> {
      const seen = await look(projects);
      const short = <T extends { text: string }>(entry: T): T => entry.text.length > PREVIEW ? { ...entry, text: `${entry.text.slice(0, PREVIEW)} ...` } : entry;
      return { tools: seen.found.tools.map(({ id, label, problems }) => ({ id, label, problems })), projects: seen.projects, offeredBefore: seen.offeredBefore,
        plan: { ...seen.plan, skills: seen.plan.skills.map(short), notes: seen.plan.notes.map(short) } };
    },
    keep: (projects: readonly string[], accepted: readonly string[], answers: Readonly<Record<string, SetupAnswer>>): Promise<SetupKeepResult> => inTurn(async () => {
      const { found, plan } = await look(projects);
      const wanted = new Set(accepted);
      const there = new Set([...plan.rules, ...plan.skills, ...plan.notes].map((entry) => entry.id));
      const changed = accepted.filter((id) => !there.has(id)).length;
      const report = await keepSetup(keepDeps(), found, answered(plan, answers), wanted);
      if (readImports(deps.dataDir).find((one) => one.id === report.importId)!.steps.some((step) => step.kind === "skill")) deps.skillsKept();
      return { importId: report.importId, rules: report.rules, skills: report.skills, notes: report.notes, changed, failed: report.failed.map(({ title, why }) => ({ title, why })) };
    }),
    undo: (id: string): Promise<SetupUndoResult> => inTurn(() => {
      importOf(id);
      if (live?.run.importId === id) live.stop.abort();
      return undoSetup(keepDeps(), id)!;
    }),
    pieces: (id: string) => current(id),
    words: (id: string, changes: readonly PieceChange[]): Promise<SetupWordsResult> => inTurn(() => {
      const known = new Map(current(id).map((piece) => [piece.id, piece]));
      // New words are only those a rewrite proved, or the person's own.
      const proven = new Map(lastRun()?.importId === id ? lastRun()!.result?.rewordings.map((one) => [one.id, one.after]) : []);
      const wrong = changes.find(({ id: piece, text }) => text !== null && text !== known.get(piece)?.text && text !== proven.get(piece));
      if (wrong) throw new SetupError(409, "these words are not from the last rewrite");
      return rewordSetup(keepDeps(), id, changes);
    }),
    async offer(id: string): Promise<RewriteOffer> {
      const pieces = current(id);
      const sized = (descriptions: boolean) => {
        const these = toRewrite(pieces, descriptions);
        return { pieces: these.length, ...callsFor(these) };
      };
      return { models: await deps.models(), rules: sized(false), all: sized(true) };
    },
    async rewrite(id: string, write: RewriteChoice, check: RewriteChoice, descriptions: boolean): Promise<SetupState> {
      const pieces = toRewrite(current(id), descriptions);
      if (!pieces.length) throw new SetupError(409, "there is nothing here to say clearer");
      const models = await deps.models();
      for (const choice of [write, check]) if (!models.some((model) => model.instanceId === choice.instanceId && model.model === choice.model)) throw new SetupError(409, "this model cannot be used now");
      if (live) throw new SetupError(409, "a rewrite is already running");
      const stop = new AbortController();
      const { most } = callsFor(pieces);
      const run: RewriteRun = { importId: id, state: "running", startedAt: now(), calls: 0, most: most.calls, write, check };
      live = { run, stop };
      saveRun(run);
      const end = (made: Partial<RewriteRun>) => {
        live = null;
        saveRun({ ...run, ...made });
      };
      void rewriteSetup(pieces, {
        write: (prompt) => deps.ask(write, prompt, stop.signal), check: (prompt) => deps.ask(check, prompt, stop.signal),
        signal: stop.signal, maxCalls: most.calls, onProgress: (calls) => { run.calls = calls; },
      }).then((result) => end({ state: "done", result }), (error: unknown) => end(stop.signal.aborted ? { state: "stopped" } : { state: "failed", why: error instanceof Error ? error.message : String(error) }))
        .catch((error: unknown) => deps.log(`[bring-setup] the rewrite's end could not be saved: ${error instanceof Error ? error.message : String(error)}`));
      return state();
    },
    stop(): SetupState {
      live?.stop.abort();
      return state();
    },
  };
}
export type SetupService = ReturnType<typeof createSetupService>;
