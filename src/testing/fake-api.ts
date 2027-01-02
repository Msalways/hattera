// An in-process fake of the server's JSON API for component tests: stubs the
// global fetch, so calls made through request() (src/lib/api.ts) still have
// their answers checked against the route contracts. The handler gets the
// path as requested (with its query), the method and the parsed JSON body; it
// returns the 200 answer, or throws to answer a refusal whose `error` is the
// thrown message (which ApiError then carries), with the error's own `status`
// when it has one, else 500.
import { vi } from "vitest";

/** The same for a test whose stub stands in for api() itself: it gets the path
 * and, unless it is a plain read, the request's init. */
export function serveFromApi(api: (path: string, init?: RequestInit) => Promise<unknown>): void {
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    try {
      return Response.json((await api(input, (init?.method ?? "GET") === "GET" ? undefined : init)) ?? {});
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  });
}

export type FakeApiHandler = (path: string, method: string, body: any) => unknown;

export function serveFakeApi(handle: FakeApiHandler): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    let status = 200;
    let answer: unknown;
    try {
      answer = await handle(input, method, body);
    } catch (error) {
      status = (error as { status?: number }).status ?? 500;
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    return new Response(JSON.stringify(answer ?? {}), { status, headers: { "content-type": "application/json" } });
  }));
}
