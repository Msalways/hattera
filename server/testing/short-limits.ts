// A module for `node --import`, so that a test of a real child process need
// not wait for limits of minutes. It changes the clock, not the code tested.
const code = `
// A deadline of 30 seconds comes after one.
const timeout = AbortSignal.timeout;
AbortSignal.timeout = (ms) => timeout.call(AbortSignal, Math.ceil(ms / 30));
// fetch's own limits on a silent server, 300 seconds each, come after 0.3.
void new Headers();
const name = Symbol.for("undici.globalDispatcher.1");
globalThis[name] = new globalThis[name].constructor({ headersTimeout: 300, bodyTimeout: 300 });
`;
export const SHORT_LIMITS = `data:text/javascript,${encodeURIComponent(code)}`;
