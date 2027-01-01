// The Helpers tab's data: the boards of one conversation, asked for again when
// a helpers.changed frame names it (store.tsx).
import { helperRoutes, type HelperBoardsResponse } from "../../shared/api/helpers";
import { request } from "@/lib/api";
import { useServerResource } from "./server-cache";

export const helpersKey = (threadId: string) => `helpers:${threadId}`;

export function useThreadHelpers(threadId: string) {
  return useServerResource<HelperBoardsResponse>(helpersKey(threadId), () => request(helperRoutes.list, { params: { threadId } }));
}
