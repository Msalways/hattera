// A model saved on a bot or thread that its engine does not list now (the
// engine's list changed under it: an update, or the engine listing its own
// models where Hattera showed the list it ships). The picker shows it apart
// from the listed rows, as "saved, not in the current list", so it is neither
// dropped from view nor passed off as listed.
import type { InstanceInfo } from "@/state/store";

type ModelOption = InstanceInfo["models"]["options"][number];

/** The saved ids, in order and once each, that `models` does not list. The
 * catalog's default counts as listed even when it is not repeated. */
export function savedUnlistedModels(
  models: InstanceInfo["models"] | undefined,
  saved: ReadonlyArray<string | null | undefined>,
): ModelOption[] {
  if (!models) return [];
  const listed = new Set([models.default, ...models.options.map((option) => option.id)]);
  const out: ModelOption[] = [];
  for (const id of saved) {
    if (!id?.trim() || listed.has(id)) continue;
    listed.add(id);
    out.push({ id, label: id });
  }
  return out;
}
