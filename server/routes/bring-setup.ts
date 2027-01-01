// /api/bring-setup: what a person's agent tools on this computer have, and
// the steps to keep it, take it back and say it clearer (bring-setup/service.ts).
//
// Admin only: the path is not a client route (server/request-auth.ts), and a
// request carrying a bot's turn capability is refused whatever its scope: it
// reads the person's home folder, and what is kept steers every bot. For that
// same reason a change must prove a person made it while any bot works.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import { bringSetupRoutes, type KeepBody, type RewriteBody } from "../../shared/api/bring-setup.ts";
import { SetupError, type SetupService } from "../bring-setup/service.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BringSetupRouteDeps {
  /** Null where this is not the person's own computer. */
  setup(): SetupService | null;
  /** The request carries a bot's turn capability. */
  fromBot(req: IncomingMessage): boolean;
  /** A widening that cannot prove a person made it while a bot works. */
  widenRefused(auth: RequestAuth): boolean;
}

const BASE = "/api/bring-setup";
const IMPORT = /^\/api\/bring-setup\/imports\/([\w-]{1,64})\/(undo|pieces|words|rewrite)$/;
const id = z.string().min(1).max(200);
const projects = z.array(z.string().min(1).max(4_096)).max(500);
const choice = z.strictObject({ instanceId: id, model: z.string().max(200) });
const lookBody = z.strictObject({ projects });
const keepBody: z.ZodType<KeepBody> = z.strictObject({ projects, accepted: z.array(id).max(5_000), answers: z.record(id, z.enum(["first", "second", "both"])) });
const wordsBody = z.strictObject({ changes: z.array(z.strictObject({ id, text: z.string().max(40_000).nullable() })).min(1).max(5_000) });
const rewriteBody: z.ZodType<RewriteBody> = z.strictObject({ write: choice, check: choice, descriptions: z.boolean() });

export function createBringSetupRoutes(deps: BringSetupRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== BASE && !path.startsWith(`${BASE}/`)) return PASS;
    res.setHeader("cache-control", "no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Only the owner can bring a setup into Hattera." });
    const setup = deps.setup();
    if (!setup) return json(res, 404, { error: "A setup can only be brought in on your own computer." });
    const body = async <T>(shape: z.ZodType<T>): Promise<T> => {
      const read = shape.safeParse(await readBody(req).catch(() => undefined));
      if (!read.success) throw new SetupError(400, read.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
      return read.data;
    };
    const byPerson = () => { if (deps.widenRefused(auth)) throw new SetupError(409, "Changing what every bot follows while a bot is working needs a person: do it in the app."); };
    const [, importId, step] = IMPORT.exec(path) ?? [];
    try {
      switch (`${method} ${step ?? path}`) {
        case `GET ${BASE}`: return json(res, 200, setup.state());
        case `POST ${bringSetupRoutes.look.path}`: return json(res, 200, await setup.look((await body(lookBody)).projects));
        case `POST ${bringSetupRoutes.keep.path}`: {
          const wanted = await body(keepBody);
          byPerson();
          return json(res, 200, await setup.keep(wanted.projects, wanted.accepted, wanted.answers));
        }
        case `POST ${bringSetupRoutes.stop.path}`: return json(res, 200, setup.stop());
        case "POST undo": byPerson(); return json(res, 200, await setup.undo(importId!));
        case "GET pieces": return json(res, 200, { pieces: setup.pieces(importId!) });
        case "POST words": {
          const { changes } = await body(wordsBody);
          byPerson();
          return json(res, 200, await setup.words(importId!, changes));
        }
        case "GET rewrite": return json(res, 200, await setup.offer(importId!));
        case "POST rewrite": {
          const wanted = await body(rewriteBody);
          return json(res, 202, await setup.rewrite(importId!, wanted.write, wanted.check, wanted.descriptions));
        }
        default: return json(res, 404, { error: "no such step" });
      }
    } catch (error) {
      if (error instanceof SetupError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
