// How every screen names a model: the real model first, then the program it
// runs in ("{model}, in {program}"). A program's own short name for a model
// says nothing to a person, so it never stands as one: the pool says which
// model it is (`shownAs`), else the engine's list does, else the screen says
// in words that nobody knows yet. This is the one place that decides it.
import { t } from "@/lib/i18n";
import type { InstanceInfo } from "../../shared/api/instances";
import type { ModelMention, PoolEntry, PoolResponse } from "../../shared/routing";
import type { WireMessage as Message } from "../../shared/wire";

export interface NamedSelection {
  instanceId: string;
  model: string;
  variant?: string;
}
type ModelOption = InstanceInfo["models"]["options"][number];
type Program = Pick<InstanceInfo, "instanceId" | "displayName"> & { models?: InstanceInfo["models"] };
export interface NameSources {
  instances: readonly Program[];
  pool: Pick<PoolResponse, "entries"> | null;
}

export interface ModelName {
  /** The real model, or words that say it is not known. */
  model: string;
  /** The account's program, by the name the person gave it. */
  program: string;
  /** False when `model` is words rather than a name. */
  known: boolean;
}

/** The entry that stands for a choice: by its own id, by a short name of the
 * same model, or by the exact id an engine reported. */
function entryFor(pool: NameSources["pool"], { instanceId, model }: NamedSelection): PoolEntry | undefined {
  const own = pool?.entries.filter((entry) => entry.instanceId === instanceId) ?? [];
  return own.find((entry) => entry.model === model) ?? own.find((entry) => entry.alsoAs.includes(model)) ?? own.find((entry) => entry.shownAs.exactId === model);
}

export function nameModel(sources: NameSources, selection: NamedSelection): ModelName {
  const instance = sources.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  const program = instance?.displayName || selection.instanceId;
  const named = (model: string): ModelName => ({ model: selection.variant ? `${model} (${selection.variant})` : model, program, known: true });
  const entry = entryFor(sources.pool, selection);
  if (entry?.shownAs.name) return named(entry.shownAs.name);
  const option = instance?.models?.options?.find((candidate) => candidate.id === selection.model);
  // The program's own choice: the one row of a program that lists nothing
  // else, or a choice from before that says its model after its next run.
  if (option?.ownChoice) return { model: t(instance!.models!.options.some((other) => !other.ownChoice) ? "model.name.notKnownYet" : "model.name.ownChoice"), program, known: false };
  // A name that moves with the newest version, and nothing says which it is.
  if (entry?.identity && !entry.identity.known && entry.identity.why === "alias") return { model: t("model.name.notKnownYet"), program, known: false };
  if (option) return named(option.label);
  // Stored before, not listed any more: the program's own pointer names no model.
  if (!selection.model || selection.model === instance?.models?.default) return { model: t("model.name.notKnownYet"), program, known: false };
  return named(selection.model);
}

/** "Model, in Program". */
export const nameInWords = ({ model, program, known }: ModelName): string =>
  t(known ? "model.name.inProgram" : "model.name.unknownInProgram", { model, program });

/** A text the lead model reads carries ids ("id k3x9a"); a person reads the
 * model and its program there. `words` is nameInWords of nameModel. */
export const withModelNames = (text: string, models: readonly ModelMention[] | undefined, words: (selection: NamedSelection) => string): string =>
  (models ?? []).reduce((left, mention) => left.replace(new RegExp(`\\bid ${mention.id}\\b`, "g"), () => words(mention)), text);

/** The message as a person reads it. The stored one stays as it is: its text
 * goes back to the lead's model. */
export function messageWithNames(message: Message, words: (selection: NamedSelection) => string): Message {
  const { models } = message;
  if (!models?.length) return message;
  const named = (text: string) => withModelNames(text, models, words);
  return {
    ...message,
    ...(message.text === undefined ? {} : { text: named(message.text) }),
    ...(message.tool ? { tool: { ...message.tool, name: named(message.tool.name) } } : {}),
    ...(message.runCard ? { runCard: { ...message.runCard, blockers: message.runCard.blockers.map(named) } } : {}),
  };
}

/** The models a picker offers from one engine: its list without its own
 * choice, which is no model, unless it lists nothing else; and each model
 * once, under its real name. `keep` are choices already made, which stay. */
export function modelsToOffer(sources: NameSources, instance: InstanceInfo, keep: readonly (string | undefined)[] = []): ModelOption[] {
  const models = instance.models.options.filter((option) => !option.ownChoice);
  const own = sources.pool?.entries.filter((entry) => entry.instanceId === instance.instanceId) ?? [];
  const listed = new Set(models.map((option) => option.id));
  // A short name beside the exact id of the same model is one model.
  const twice = new Set(own.filter((entry) => listed.has(entry.model)).flatMap((entry) => entry.alsoAs));
  const offered = models.filter((option) => !twice.has(option.id) || keep.includes(option.id));
  return (models.length ? offered : instance.models.options)
    .map((option) => ({ ...option, label: nameModel(sources, { instanceId: instance.instanceId, model: option.id }).model }));
}

/** The model a new choice of this engine starts on: its default when that is
 * a model it lists, else the first one it lists. */
export function firstModel(instance: Pick<InstanceInfo, "models">): string {
  const models = instance.models.options.filter((option) => !option.ownChoice);
  return (models.find((option) => option.id === instance.models.default) ?? models[0])?.id ?? instance.models.default;
}
