// What the `hattera serve` process that started this server tells it, over
// the server's stdin (server/cli.ts runServe). First a per-launch secret, one
// line. Then whether Enter in its terminal gives a sign-in link: "enter on",
// "enter off", or "enter unknown" while it cannot tell. The pipe stays open
// for as long as that process lives, so its end means off too.
//
// Never an environment variable: every engine this server starts inherits its
// environment, and a variable could not follow a terminal that goes away.
import type { Readable } from "node:stream";

export type EnterState = "on" | "off" | "unknown";
export const enterLine = (state: EnterState) => `enter ${state}`;
const ENTER_LINES = new Map((["on", "off", "unknown"] as const).map((state) => [enterLine(state), state]));
const OWNER_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_LINE = 256;

export interface ServingCli {
  /** The secret that proves a request comes from that process. */
  ownerToken(): string | undefined;
  /** Whether Enter in its terminal gives a sign-in link now. */
  enter(): EnterState;
}

export function listenToServingCli(stdin: Readable): ServingCli {
  let token: string | undefined;
  let enter: EnterState = "unknown";
  let received = "";
  const gone = () => { enter = "off"; };
  stdin.setEncoding("utf8");
  stdin.on("error", gone);
  stdin.on("end", gone);
  stdin.on("close", gone);
  stdin.on("data", (chunk: string) => {
    received += chunk;
    const lines = received.split("\n");
    received = (lines.pop() ?? "").slice(0, MAX_LINE);
    for (const line of lines) {
      if (token === undefined) { if (OWNER_TOKEN.test(line)) token = line; }
      else enter = ENTER_LINES.get(line) ?? enter;
    }
  });
  // The open pipe must not keep a server alive that is otherwise done.
  if ("unref" in stdin && typeof stdin.unref === "function") stdin.unref();
  return { ownerToken: () => token, enter: () => enter };
}
