// K-17: the vector search add-on's components (server/knowledge/components):
//   GET    /api/knowledge/embeddings/components         what the turn-on sheet shows: each
//                                                       component, its size and licences, and
//                                                       the download in progress
//   POST   /api/knowledge/embeddings/components/accept  body { totalBytes, licences: [{ id, version }] },
//                                                       exactly what the sheet showed; starts the download
//   DELETE /api/knowledge/embeddings/components         deletes all three (turning embeddings off)
// K-19: the add-on's switch (server/knowledge/embeddings.ts):
//   GET    /api/knowledge/embeddings                    on or off, backfill progress, the index
//                                                       kind and its notice, the embedder's state
//   POST   /api/knowledge/embeddings/on                 refused (409, with the reason) while any
//                                                       component is unpinned or not downloaded
//   POST   /api/knowledge/embeddings/off                body { deleteComponents }: removes every
//                                                       vector, and on request the components
// Nothing is fetched before an acceptance that matches the current sheet,
// and nothing while any component is not pinned. The owner's only: the
// session must hold the admin scope, and a request that carries a bot's turn
// capability is refused with 403. 409 while knowledge is off, since the
// download ledger lives in hattera.db.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import { ComponentRefusal, type ComponentInstaller } from "../knowledge/components/download.ts";
import { EmbeddingsRefusal, type Embeddings } from "../knowledge/embeddings.ts";
import type { EmbeddingComponentKind, EmbeddingComponentsAcceptance, EmbeddingComponentsResponse, EmbeddingsStatusResponse } from "../../shared/knowledge.ts";
import { KNOWLEDGE_OFF } from "./knowledge-status.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface KnowledgeEmbeddingsDeps {
  /** The installer, or null while knowledge or the spine is off. */
  installer(): ComponentInstaller | null;
  /** The add-on's switch, or null while knowledge or the spine is off. */
  embeddings?(): Embeddings | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
}

const PATH = "/api/knowledge/embeddings/components";
const ACCEPT_PATH = `${PATH}/accept`;
const SWITCH_PATH = "/api/knowledge/embeddings";
const ON_PATH = `${SWITCH_PATH}/on`;
const OFF_PATH = `${SWITCH_PATH}/off`;
const offBody = z.strictObject({ deleteComponents: z.boolean() });
const OWNER_ACTOR = "person";

const acceptance: z.ZodType<EmbeddingComponentsAcceptance> = z.strictObject({
  totalBytes: z.number().int().min(0),
  licences: z.array(z.strictObject({ id: z.string().min(1).max(100), version: z.string().max(200) })).max(50),
});

const answer = (installer: ComponentInstaller, extra: Partial<EmbeddingComponentsResponse> = {}): EmbeddingComponentsResponse =>
  ({ plan: installer.plan(), job: installer.job(), ...extra });

export function createKnowledgeEmbeddingsRoutes(deps: KnowledgeEmbeddingsDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const read = path === PATH && method === "GET";
    const accept = path === ACCEPT_PATH && method === "POST";
    const remove = path === PATH && method === "DELETE";
    const status = path === SWITCH_PATH && method === "GET";
    const on = path === ON_PATH && method === "POST";
    const off = path === OFF_PATH && method === "POST";
    if (!read && !accept && !remove && !status && !on && !off) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "Only the owner can see or change the vector search add-on, with an administrator session." });
    }
    if (status || on || off) {
      const embeddings = deps.embeddings?.() ?? null;
      if (!embeddings) return json(res, 409, { error: KNOWLEDGE_OFF });
      try {
        if (status) return json(res, 200, embeddings.status() satisfies EmbeddingsStatusResponse);
        if (on) return json(res, 200, (await embeddings.turnOn(OWNER_ACTOR)) satisfies EmbeddingsStatusResponse);
        const parsed = offBody.safeParse(await readBody(req, 1024).catch(() => undefined));
        if (!parsed.success) return json(res, 400, { error: "Send { deleteComponents: true or false }." });
        const answer = embeddings.turnOff(OWNER_ACTOR, parsed.data);
        return json(res, 200, { ...answer, removed: answer.removed as EmbeddingComponentKind[] } satisfies EmbeddingsStatusResponse);
      } catch (error) {
        if (error instanceof EmbeddingsRefusal || error instanceof ComponentRefusal) return json(res, error.status, { error: error.message });
        throw error;
      }
    }
    const installer = deps.installer();
    if (!installer) return json(res, 409, { error: KNOWLEDGE_OFF });
    if (read) return json(res, 200, answer(installer));
    try {
      if (remove) return json(res, 200, answer(installer, { removed: installer.remove(OWNER_ACTOR) }));
      const parsed = acceptance.safeParse(await readBody(req, 16 * 1024).catch(() => undefined));
      if (!parsed.success) return json(res, 400, { error: "Send { totalBytes, licences: [{ id, version }] } exactly as the sheet showed them." });
      installer.accept(parsed.data, OWNER_ACTOR);
      return json(res, 202, answer(installer));
    } catch (error) {
      if (error instanceof ComponentRefusal) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
