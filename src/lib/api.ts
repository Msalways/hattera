// The client's one way to the server's JSON API. `request(route, ...)` takes a
// contract from shared/api and returns its typed response; in development and
// in tests it also checks the response against the contract's schema, so a
// server that drifts from its contract fails loudly instead of feeding the UI
// a shape it does not expect. `api(path)` is the untyped call it replaces: no
// new code uses it (scripts/testing/api-call-ratchet.test.ts counts them).
import {
  routePath,
  type AnyRoute,
  type PathOf,
  type PathParamNames,
  type PathParams,
  type QueryOf,
  type RequestOf,
  type ResponseOf,
} from "../../shared/api/contract";

export class ApiError extends Error {
  readonly status: number;
  /** The refusal's JSON body, for callers that read more than `error`. */
  readonly body?: Record<string, unknown>;
  constructor(message: string, status: number, body?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** A 2xx response that does not match its route's contract. Raised only where
 * responses are checked: development and tests. */
export class ContractError extends Error {
  readonly route: string;
  readonly issues: string[];
  constructor(route: string, issues: string[]) {
    super(`${route} answered a response that does not match its contract: ${issues.join("; ")}`);
    this.name = "ContractError";
    this.route = route;
    this.issues = issues;
  }
}

export type ApiInit = RequestInit & { timeoutMs?: number };

export async function api<T = any>(path: string, init?: ApiInit): Promise<T> {
  // timeoutMs races the fetch against AbortSignal.timeout, combined with any
  // caller signal so either can cancel. Omitted means no behavior change.
  const { timeoutMs, signal, ...rest } = init ?? {};
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...rest,
    signal: timeoutMs === undefined
      ? signal
      : signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = body?.error;
    const message = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : `${res.status} ${res.statusText}`;
    throw new ApiError(message, res.status, body);
  }
  return body;
}

/** Responses are checked against their contract in development and tests.
 * A production build drops the check: `import.meta.env.DEV` is a constant
 * there, so the schema walk never runs on a user's machine. */
const CHECK_RESPONSES = import.meta.env.DEV;

type ParamsArg<R> = [PathParamNames<PathOf<R>>] extends [never] ? { params?: undefined } : { params: PathParams<PathOf<R>> };
type BodyArg<R> = [RequestOf<R>] extends [undefined] ? { body?: undefined } : { body: RequestOf<R> };
export type RequestArgs<R extends AnyRoute> = ParamsArg<R> & BodyArg<R> & {
  query?: QueryOf<R>;
  signal?: AbortSignal;
  timeoutMs?: number;
};
type NeedsArgs<R> = [PathParamNames<PathOf<R>>] extends [never] ? ([RequestOf<R>] extends [undefined] ? false : true) : true;

/** Call a route through its contract. Path parameters are encoded, the body
 * is sent as JSON, and the answer is the contract's response type. */
export async function request<R extends AnyRoute>(
  route: R,
  ...[args]: NeedsArgs<R> extends true ? [RequestArgs<R>] : [RequestArgs<R>?]
): Promise<ResponseOf<R>> {
  const { params, body, query, signal, timeoutMs } = (args ?? {}) as { params?: Record<string, string>; body?: unknown; query?: Record<string, string | number | boolean | undefined>; signal?: AbortSignal; timeoutMs?: number };
  const path = routePath(route.path, params ?? {}, query);
  const answer = await api<unknown>(path, {
    method: route.method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  if (CHECK_RESPONSES) {
    const checked = route.response.safeParse(answer);
    if (!checked.success) {
      throw new ContractError(
        `${route.method} ${route.path}`,
        checked.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`),
      );
    }
  }
  // The answer itself, not zod's parsed copy: a schema that leaves an
  // optional field out must not strip it from what the UI receives.
  return answer as ResponseOf<R>;
}
