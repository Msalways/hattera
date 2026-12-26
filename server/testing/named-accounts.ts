// Two accounts of different makers for tests about names and levels, with the
// identity and the facts of real entries of the public list: `claude` as its
// program lists it (its own choice, short names beside exact ids), and `grok`.
import type { SelectableInstance } from "../default-model-selection.ts";
import { identifyName, identifyRun, type IdentifyRun } from "../routing/model-identity.ts";
import type { PoolStoreOptions } from "../routing/pool.ts";
import type { MakerIndex } from "../model-catalog/makers.ts";
import { publicMakers } from "./public-list.ts";

export type TestOption = SelectableInstance["models"]["options"][number];

const PROVIDER: Record<string, string> = { claude: "anthropic", grok: "xai", gemini: "google", gpt: "openai" };
export const option = (account: string, id: string, more: Partial<TestOption> = {}): TestOption => ({ id, label: id, vendor: PROVIDER[account]!, ...more });

export const testAccount = (account: string, models: readonly (string | TestOption)[], more: Partial<SelectableInstance> & { starts?: string } = {}): SelectableInstance => {
  const options = models.map((model) => (typeof model === "string" ? option(account, model) : model));
  const { starts, ...rest } = more;
  return { instanceId: account, driverKind: `${account}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" }, models: { default: starts ?? options[0]?.id ?? "", options }, ...rest };
};

/** Its own choice, by its listing Opus 5.6. */
export const OWN = option("claude", "default", { label: "Recommended", ownChoice: true, resolvesTo: "claude-opus-5-6" });
export const OPUS = option("claude", "opus", { label: "Opus", resolvesTo: "claude-opus-5-6" });

/** What the runtime gives the pool: which model a name or a run is, and what
 * the list says of it. `makers` may change, as a refresh of the list does. */
export function knownBy(engines: () => readonly SelectableInstance[], makers: () => MakerIndex = (() => { const index = publicMakers(); return () => index; })()): Required<Pick<PoolStoreOptions, "identify" | "facts">> & { identifyRun: IdentifyRun } {
  return {
    identify: (engine, model) => identifyName({ listed: engine.models, makers: makers(), model }),
    identifyRun: ({ instanceId, requested, reported }) => identifyRun({ listed: engines().find((engine) => engine.instanceId === instanceId)?.models ?? null, makers: makers(), requested, reported }),
    facts: (identity) => (identity.known ? makers().facts(identity.maker, identity.id) : null),
  };
}
