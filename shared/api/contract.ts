// One contract per HTTP route the UI calls (UI-02, F2): its method, its path
// pattern, the request body's type and the response's schema. The server and
// the client read the same record, so a route's shape is written once.
//
// The response schema is a zod schema typed against the response type (often
// an interface in shared/routing.ts or shared/wire.ts): `z.ZodType<T>` makes
// the compiler refuse a schema whose required fields disagree with T. Optional
// fields may be left out of a schema; nested records the UI does not read
// from this route are checked by shape (an object with an id), not field by
// field. The client checks every response against its schema in development
// and in tests (src/lib/api.ts), never in a production build.
import { z } from "zod";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The `:name` segments of a path pattern, as a union of names. */
export type PathParamNames<P extends string> =
  P extends `${string}:${infer Name}/${infer Rest}` ? Name | PathParamNames<`/${Rest}`>
    : P extends `${string}:${infer Name}` ? Name
      : never;

/** Values for a pattern's `:name` segments; `never` keys when it has none. */
export type PathParams<P extends string> = { [K in PathParamNames<P>]: string };

/** Marks a route that takes no JSON body. */
export type NoBody = undefined;

export interface RouteContract<
  M extends HttpMethod = HttpMethod,
  P extends string = string,
  Req = unknown,
  Res = unknown,
  Q extends Record<string, string | number | boolean | undefined> = Record<string, never>,
> {
  readonly method: M;
  /** `/api/...` with `:name` for each path parameter. */
  readonly path: P;
  readonly response: z.ZodType<Res>;
  /** Type only: what the request body must be. Never read at run time. */
  readonly request?: Req;
  /** Type only: the query parameters the route reads. */
  readonly query?: Q;
}

export type AnyRoute = RouteContract<HttpMethod, string, any, any, any>;
export type RequestOf<R> = R extends RouteContract<HttpMethod, string, infer Req, unknown, any> ? Req : never;
export type ResponseOf<R> = R extends RouteContract<HttpMethod, string, any, infer Res, any> ? Res : never;
export type QueryOf<R> = R extends RouteContract<HttpMethod, string, any, any, infer Q> ? Q : never;
export type PathOf<R> = R extends RouteContract<HttpMethod, infer P, any, any, any> ? P : never;

/** Declare a route. `Req` and `Q` are given as type arguments; the response
 * type comes from the schema. */
export function route<Req = NoBody, Q extends Record<string, string | number | boolean | undefined> = Record<string, never>>() {
  return <M extends HttpMethod, P extends string, Res>(method: M, path: P, response: z.ZodType<Res>): RouteContract<M, P, Req, Res, Q> =>
    ({ method, path, response });
}

/** The concrete path for a pattern: each `:name` replaced by its encoded
 * value, then the defined query parameters appended. */
export function routePath<P extends string>(pattern: P, params: PathParams<P>, query?: Record<string, string | number | boolean | undefined>): string {
  const values = params as Record<string, string>;
  const path = pattern.replace(/:([A-Za-z]\w*)/g, (_, name: string) => {
    const value = values[name];
    if (typeof value !== "string" || value === "") throw new Error(`${pattern}: no value for :${name}`);
    return encodeURIComponent(value);
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) search.set(key, String(value));
  const text = search.toString();
  return text ? `${path}?${text}` : path;
}

/** A schema for a large record another module already types (a bot, a room,
 * a routine): checks that it is an object carrying the named fields, and
 * leaves the record's own fields to the code that reads them. */
export function recordWith<T>(name: string, fields: readonly string[]): z.ZodType<T> {
  return z.custom<T>(
    (value) => typeof value === "object" && value !== null && fields.every((field) => field in value),
    { message: `expected ${name} with ${fields.join(", ")}` },
  );
}
