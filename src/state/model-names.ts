// The naming function (lib/model-name.ts) with what the app holds: the
// engines, and the pool while model routing runs. The pool is read once for
// every view that names a model, not again for each.
import { useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { request } from "@/lib/api";
import { routingSpineRunning } from "@/lib/feature-flags";
import { messageWithNames, modelsToOffer, nameInWords, nameModel, type ModelName, type NamedSelection, type NameSources } from "@/lib/model-name";
import { useAppSelector, shallowEqual } from "@/state/app-store";
import { routingRoutes } from "../../shared/api/routing";
import type { InstanceInfo } from "../../shared/api/instances";
import type { PoolResponse } from "../../shared/routing";
import type { AppState, Message } from "./store";
import { ROUTING_POOL_KEY } from "./routing-reads";
import { ServerCacheContext } from "./server-cache";

export interface ModelNames {
  sources: NameSources;
  name(selection: NamedSelection): ModelName;
  /** "Model, in Program". */
  words(selection: NamedSelection): string;
  offer(instance: InstanceInfo, keep?: readonly (string | undefined)[]): InstanceInfo["models"]["options"];
}

const nothing = () => () => {};

export function useModelNames(): ModelNames {
  return useModelNamesOf(useAppSelector((store) => ({ instances: store.instances, config: store.config }), shallowEqual));
}

/** The same, for a view that already holds the app's state. */
export function useModelNamesOf({ instances, config }: Pick<AppState, "instances" | "config">): ModelNames {
  const running = routingSpineRunning(config);
  const cache = useContext(ServerCacheContext);
  const subscribe = useCallback((listener: () => void) => cache?.subscribe(ROUTING_POOL_KEY, listener) ?? nothing(), [cache]);
  const read = useCallback(() => cache?.read<PoolResponse>(ROUTING_POOL_KEY).data ?? null, [cache]);
  const pool = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    if (cache && running && cache.read(ROUTING_POOL_KEY).status === "loading") void cache.fetch(ROUTING_POOL_KEY, () => request(routingRoutes.pool));
  }, [cache, running]);
  return useMemo(() => {
    const sources: NameSources = { instances: instances ?? [], pool };
    return {
      sources,
      name: (selection) => nameModel(sources, selection),
      words: (selection) => nameInWords(nameModel(sources, selection)),
      offer: (instance, keep) => modelsToOffer(sources, instance, keep),
    };
  }, [instances, pool]);
}

/** A thread's messages as a person reads them: the model's name where the
 * text the lead's model reads has an id. The same array when none has one, and
 * the same message each time while the names stay. */
export function useMessagesWithNames(messages: Message[]): Message[] {
  const { words } = useModelNames();
  const seen = useMemo(() => ({ words, named: new WeakMap<Message, Message>() }), [words]);
  return useMemo(() => {
    if (!messages.some((message) => message.models?.length)) return messages;
    return messages.map((message) => {
      const named = seen.named.get(message) ?? messageWithNames(message, seen.words);
      seen.named.set(message, named);
      return named;
    });
  }, [messages, seen]);
}
