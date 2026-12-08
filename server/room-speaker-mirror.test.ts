// A4 (1b-03 leftovers): a room's busyBotId is a room-level mirror that says
// only that some thread of the room has a speaker. Code about one thread
// reads that thread's own speaker (groupSpeakers), and code that ends a
// speaker moves the mirror to the room's remaining speaker rather than
// clearing it. Runs the real functions from runtime.ts without starting a
// server (the managed-desktop-cleanup pattern), and reads runtime.ts with
// the TypeScript parser for the mirror writes.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const RUNTIME = new URL("./runtime.ts", import.meta.url);
const source = readFileSync(RUNTIME, "utf8");

/** The source from the line starting with `start` to the line starting with `end`. */
function section(start: string, end: string): string {
  const from = source.indexOf(`\n${start}`);
  const to = from < 0 ? -1 : source.indexOf(`\n${end}`, from + 1);
  if (from < 0 || to < 0) throw new Error(`runtime.ts section moved: ${start}`);
  return source.slice(from + 1, to);
}

describe("a provider's session.exited in a room thread", () => {
  const ignored = (event: { type: string; threadId: string; turnId?: string }) => {
    const context = vm.createContext({
      isTurnEventQuarantined: () => false,
      pendingCancelledProviderHandshakes: null, retiredProviderTurns: null,
      // Thread "speaking" has a speaker; "idle" is another thread of the same
      // room, so the room-level mirror names the speaking thread's bot.
      groupSpeakers: new Map([["speaking", { botId: "bot-a", name: "A", color: "" }]]),
      store: { botByThread: () => undefined, groupByThread: () => ({ id: "room", busyBotId: "bot-a" }) },
      threadBusy: () => false,
    });
    vm.runInContext(ts.transpileModule(section("function shouldIgnoreProviderEvent(", "function directTurnClaimIsCurrent("),
      { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText, context);
    return context.shouldIgnoreProviderEvent(event) as boolean;
  };

  it("is left to the running turn only in the thread that has a speaker", () => {
    expect(ignored({ type: "session.exited", threadId: "speaking" })).toBe(true);
    // Another thread of the same room is idle: its exit is handled, not ignored
    // because the room's mirror names a speaker elsewhere.
    expect(ignored({ type: "session.exited", threadId: "idle" })).toBe(false);
    expect(ignored({ type: "session.exited", threadId: "speaking", turnId: "turn-1" })).toBe(false);
  });
});

describe("the room-level busyBotId mirror", () => {
  it("is never cleared outright in runtime.ts: a speaker's end moves it to the room's remaining speaker", () => {
    const file = ts.createSourceFile("runtime.ts", source, ts.ScriptTarget.Latest, true);
    const cleared: number[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "busyBotId" && node.initializer.kind === ts.SyntaxKind.NullKeyword) {
        cleared.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(cleared.map((line) => `server/runtime.ts:${line} sets busyBotId to null; use activeGroupSpeaker(group.id)?.botId ?? null`)).toEqual([]);
  });
});
