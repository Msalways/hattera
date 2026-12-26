// Which of an engine's listed rows are models. Some programs list, beside
// their models, a row for "whatever I pick myself" (ModelCatalog option
// `ownChoice`, set by the driver). That row does not say which model it is,
// so nobody is offered it beside real ones. A program that lists nothing else
// keeps it: it is then the one way to use that program.

/** What is read of a row (contracts.ts ModelCatalog). */
interface Row {
  id: string;
  ownChoice?: true;
  resolvesTo?: string;
}
interface Listed<T extends Row> {
  options: readonly T[];
}

/** The rows to offer. */
export function offeredModels<T extends Row>(models: Listed<T>): T[] {
  const real = models.options.filter((option) => !option.ownChoice && option.id.trim());
  return real.length ? real : models.options.filter((option) => option.id.trim());
}

/** Its row for its own choice, beside models it could be. */
export const ownChoiceOf = <T extends Row>(models: Listed<T>): T | null =>
  models.options.some((option) => !option.ownChoice && option.id.trim()) ? models.options.find((option) => option.ownChoice && option.id.trim()) ?? null : null;

/** The listed model that is this exact one: the row with that id, else the
 * first whose name the program says runs it. Null when it lists none. */
const rowFor = <T extends Row>(models: Listed<T>, exact: string): T | null => {
  const real = offeredModels(models);
  return real.find((option) => option.id === exact) ?? real.find((option) => option.resolvesTo === exact) ?? null;
};

/** The model an engine starts on: its default when that is a model; the one
 * its own choice stands for by its listing; its own choice while nothing says
 * which that is, since the first model it lists may be its dearest. Without a
 * default, the first it lists; empty when it lists nothing. */
export function startModel(models: Listed<Row> & { default: string }): string {
  const own = ownChoiceOf(models);
  const preferred = models.default.trim();
  if (preferred && preferred !== own?.id) return models.default;
  const stands = own?.resolvesTo ? rowFor(models, own.resolvesTo) : null;
  return (stands ?? own ?? offeredModels(models)[0])?.id ?? "";
}
