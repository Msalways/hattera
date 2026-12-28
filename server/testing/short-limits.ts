// A module for `node --import`, so that a test of a real child process need
// not wait for limits of minutes. It changes the clock, not the code tested.
const code = (atLeast: number, fetchMs: number) => `
// A deadline of 30 seconds comes after one, or after the least that is asked for.
const timeout = AbortSignal.timeout;
// Up to a second it is one step of a deadline (awake-limit.ts), shorter by as much.
AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms > 1_000
  ? Math.min(ms, Math.max(${atLeast}, Math.ceil(ms / 30))) : Math.ceil(ms * Math.max(${atLeast} / 30_000, 1 / 30)));
// fetch's own limits on a silent server, 300 seconds each, come after ${fetchMs} ms.
void new Headers();
const name = Symbol.for("undici.globalDispatcher.1");
globalThis[name] = new globalThis[name].constructor({ headersTimeout: ${fetchMs}, bodyTimeout: ${fetchMs} });
`;
const module = (atLeast: number, fetchMs: number) => `data:text/javascript,${encodeURIComponent(code(atLeast, fetchMs))}`;
export const SHORT_LIMITS = module(0, 300);
/** For a server and the programs it starts: a process needs more than a second
 * to come up on a busy computer, so none is made shorter than five. */
export const SHORT_LIMITS_OF_PROGRAMS = module(5_000, 5_000);
