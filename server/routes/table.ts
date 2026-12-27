// The route table: where new HTTP routes are registered (see README.md).
// server/runtime.ts (handleRequest) runs it once per request, right after the auth gate and
// before its own inline routes, so every handler here is already authenticated.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";

/** "Not my route": the next handler, then index.ts's inline routes, get a turn. */
export const PASS: unique symbol = Symbol("route.pass");

/** What a route module starts with. Anything else it needs (store, config,
 * managers) is passed explicitly to its factory, never reached for here. */
export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** `url.pathname` */
  path: string;
  method: string;
  auth: RequestAuth;
  json: typeof json;
  readBody: typeof readBody;
}

/** Resolve with PASS to decline; anything else means the request was answered. */
export type RouteHandler = (ctx: RouteContext) => Promise<typeof PASS | void>;

export const ROUTES: RouteHandler[] = [];

/** A route under /api/internal/: runtime.ts runs these inside its internal
 * block, after it has checked the caller's turn capability, so a handler gets
 * the sending bot and its conversation already verified. */
export interface InternalRouteContext {
  res: ServerResponse;
  path: string;
  method: string;
  json: typeof json;
  /** The bot whose turn capability made this call. */
  sender: BotRecord;
  /** The conversation that turn runs in. */
  threadId: string;
  /** The request body, refused if the turn settled while it arrived. */
  readBody(): Promise<any>;
  /** Throws (401) when the turn has settled since the call was authorized. */
  requireActive(): void;
}

/** For an internal route that speaks a protocol of its own over HTTP
 * (connections.ts, MCP): it reads headers, takes large bodies exactly as
 * written and notices a caller that goes away. runtime.ts does not pass these
 * two yet; once it does they belong in InternalRouteContext. */
export interface InternalProtocolContext extends InternalRouteContext {
  req: IncomingMessage;
  /** The request body as text (readText in harness/http.ts), refused like
   * `readBody` if the turn settled while it arrived. Never parsed on the way:
   * parsing 32 MB can hold the server for seconds. `arrived` hears how many
   * bytes there are after each piece, and ends the reading by throwing. */
  readText(limit: number, arrived?: (bytes: number) => void): Promise<string>;
}

export type InternalProtocolHandler = (ctx: InternalProtocolContext) => Promise<typeof PASS | void>;

export type InternalRouteHandler = (ctx: InternalRouteContext) => Promise<typeof PASS | void>;

/** Runs handlers in order until one answers; true means stop routing. A
 * handler that wrote a response but returned PASS by mistake still counts as
 * answered, so the request can never reach a second handler. */
export async function dispatchRoutes(routes: readonly RouteHandler[], ctx: RouteContext): Promise<boolean> {
  for (const route of routes) {
    const out = await route(ctx);
    if (out !== PASS || ctx.res.headersSent || ctx.res.writableEnded) return true;
  }
  return false;
}

export const INTERNAL_ROUTES: InternalRouteHandler[] = [];

/** dispatchRoutes for /api/internal/ handlers. */
export async function dispatchInternalRoutes(routes: readonly InternalRouteHandler[], ctx: InternalRouteContext): Promise<boolean> {
  for (const route of routes) {
    const out = await route(ctx);
    if (out !== PASS || ctx.res.headersSent || ctx.res.writableEnded) return true;
  }
  return false;
}
