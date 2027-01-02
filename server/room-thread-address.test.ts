import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

import { botRoomThread, ROOM_THREADS_LISTED, roomOwnsThread, roomThreadIds, roomThreadListing, shownThreadForDisplay, shownThreadForLegacyClient } from "./room-thread-address.ts";

const task = (threadId: string) => ({ threadId, title: threadId, createdAt: 1, updatedAt: 1 });
const room = { threadId: "b", tasks: [task("b"), task("a")] };
const channel = { threadId: "dm", dm: true };

describe("room thread addressing", () => {
  it("a team room owns each task's thread and nothing else", () => {
    expect(roomOwnsThread(room, "a")).toBe(true);
    expect(roomOwnsThread(room, "b")).toBe(true);
    expect(roomOwnsThread(room, "elsewhere")).toBe(false);
  });

  it("a bot-to-bot channel owns its one thread", () => {
    expect(roomOwnsThread(channel, "dm")).toBe(true);
    expect(roomOwnsThread(channel, "b")).toBe(false);
    expect(roomThreadIds(channel)).toEqual(["dm"]);
  });

  it("lists every thread once, the shown one first", () => {
    expect(roomThreadIds(room)).toEqual(["b", "a"]);
    expect(roomThreadIds({ threadId: "b", tasks: [task("a"), task("b")] })).toEqual(["b", "a"]);
  });

  it("the shown thread is only ever named for display or a legacy client", () => {
    expect(shownThreadForDisplay(room)).toBe("b");
    expect(shownThreadForLegacyClient(room)).toBe("b");
  });
});

describe("a bot names a room's thread", () => {
  const off = { taskThreads: false, listTool: "list_rooms" } as const;
  const on = { taskThreads: true, listTool: "list_rooms" } as const;

  it("with task threads off, a missing thread is the shown one", () => {
    expect(botRoomThread(room, undefined, off)).toEqual({ ok: true, threadId: "b" });
  });

  it("with task threads on, a missing thread is refused with where to find one", () => {
    expect(botRoomThread(room, undefined, on)).toEqual({ ok: false, status: 400, error: "name the thread: list_rooms shows each room's threads" });
    expect(botRoomThread(room, undefined, { taskThreads: true, listTool: "list_room_targets" }))
      .toMatchObject({ error: "name the thread: list_room_targets shows each room's threads" });
  });

  it("a named thread must be the room's, whatever the flag", () => {
    for (const options of [off, on]) {
      expect(botRoomThread(room, "a", options)).toEqual({ ok: true, threadId: "a" });
      expect(botRoomThread(room, "elsewhere", options)).toMatchObject({ ok: false, status: 404 });
      expect(botRoomThread(room, "../x", options)).toMatchObject({ ok: false, status: 404 });
    }
  });

  it("lists a room's threads newest first, titles only while task threads are off", () => {
    expect(roomThreadListing(room)).toEqual([{ id: "b", title: "b" }, { id: "a", title: "a" }]);
    expect(roomThreadListing(channel)).toEqual([]);
    const many = { threadId: "t0", tasks: Array.from({ length: ROOM_THREADS_LISTED + 5 }, (_, index) => task(`t${index}`)) };
    expect(roomThreadListing(many)).toHaveLength(ROOM_THREADS_LISTED);
  });

  // A4: bots must not post where they would be refused.
  it("with task threads on, gives each thread its kind and status, closed ones last, before the cap", () => {
    const records: Record<string, { kind: "overview" | "task"; status: "open" | "closed" }> = {
      c: { kind: "task", status: "closed" }, b: { kind: "task", status: "open" }, a: { kind: "overview", status: "open" },
    };
    const three = { threadId: "a", tasks: [task("c"), task("b"), task("a")] };
    expect(roomThreadListing(three, (id) => records[id]!)).toEqual([
      { id: "b", title: "b", kind: "task", status: "open" },
      { id: "a", title: "a", kind: "overview", status: "open" },
      { id: "c", title: "c", kind: "task", status: "closed" },
    ]);
    // A full room keeps its open threads in the listing; closed ones drop first.
    const tasks = [task("closed-new"), ...Array.from({ length: ROOM_THREADS_LISTED }, (_, index) => task(`open-${index}`))];
    const full = roomThreadListing({ threadId: "open-0", tasks }, (id) => ({ kind: "task", status: id.startsWith("closed") ? "closed" : "open" }));
    expect(full).toHaveLength(ROOM_THREADS_LISTED);
    expect(full.every((thread) => thread.status === "open")).toBe(true);
  });
});

// The static half of 1b-03. A room record's `threadId` is the thread the owner
// last switched to. Every read of it (a property access, an element access or
// a destructuring whose receiver is typed GroupRecord or WireGroup) must sit
// in a function allowlisted below by name; anything else is a new "whatever
// thread is shown" fallback and fails with its file and line. Uses the
// TypeScript checker, not a regex, so a renamed variable cannot hide one.
const SERVER = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SERVER);
// The TypeScript compiler names every file with forward slashes, on Windows
// too ("C:/a/server/x.ts"); node:path joins with the platform separator. All
// paths handed to or compared with the program use the compiler's form.
const tsPath = (file: string) => file.split(sep).join("/");
const FIXTURE = tsPath(join(SERVER, "testing", "room-thread-fallback.fixture.ts"));

/** Where a room's shown thread may be read, by file and function, and why. */
const SHOWN_THREAD_READERS: Record<string, Record<string, string>> = {
  "server/room-thread-address.ts": {
    roomOwnsThread: "a bot-to-bot channel's one thread",
    roomThreadIds: "lists every thread of the room",
    shownThreadForDisplay: "paging, read cursors and other display",
    shownThreadForLegacyClient: "the owner's HTTP ingress for a client that names no thread",
  },
  "server/runtime.ts": {
    announceDelegatedTurn: "a bot-to-bot channel's one thread",
  },
  "server/store.ts": {
    "Store.constructor": "loading: migrates and repairs the stored shown pointer",
    "Store.groupByThread": "finds the room owning a thread, any thread",
    "Store.deleteGroup": "deletes every thread of the room",
    "Store.reconcileInterruptedGroupGoals": "lists every room thread",
    "Store.activeGroupTask": "the shown task, for the owner's display edits (a pinned message)",
    "Store.deleteGroupTask": "moves the shown pointer off a deleted thread",
    "Store.pinGroupCwd": "a bot-to-bot channel's one thread, and the shown pointer's mirror",
  },
  "server/comms-visibility.ts": {
    copyFrom: "compares it with the thread a line was said in, and sends nothing",
    mirrorExchange: "a bot-to-bot channel's one thread",
    mirrorReply: "a bot-to-bot channel's one thread",
    mirrorActivity: "a bot-to-bot channel's one thread",
  },
  "server/peer-approval.ts": { peerCardThreads: "lists every thread" },
  "server/recent-work.ts": { botThreads: "lists every thread" },
  "server/team-backup.ts": {
    history: "backs up every thread",
    createTeamBackup: "records which thread was shown",
    importTeamBackup: "restores into the room's first thread",
  },
};

interface ShownThreadRead { file: string; line: number; fn: string }

function isRoomThreadId(symbol: ts.Symbol | undefined): boolean {
  return Boolean(symbol?.declarations?.some((declaration) =>
    ts.isPropertySignature(declaration) && ts.isInterfaceDeclaration(declaration.parent) &&
    declaration.parent.name.text === "WireGroup" && declaration.getSourceFile().fileName.endsWith("/shared/wire.ts")));
}

/** The nearest named function around `node`: `name`, `Class.method` or
 * `Class.constructor`; anonymous callbacks take their caller's name. */
function enclosingFunction(node: ts.Node): string {
  for (let at = node.parent; at; at = at.parent) {
    const className = (member: ts.Node) => ts.isClassLike(member.parent) && member.parent.name ? `${member.parent.name.text}.` : "";
    if (ts.isFunctionDeclaration(at) && at.name) return at.name.text;
    if (ts.isConstructorDeclaration(at)) return `${className(at)}constructor`;
    if ((ts.isMethodDeclaration(at) || ts.isGetAccessor(at) || ts.isSetAccessor(at)) && ts.isIdentifier(at.name)) return `${className(at)}${at.name.text}`;
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && at.parent) {
      if (ts.isVariableDeclaration(at.parent) && ts.isIdentifier(at.parent.name)) return at.parent.name.text;
      if (ts.isPropertyDeclaration(at.parent) && ts.isIdentifier(at.parent.name)) return `${className(at.parent)}${at.parent.name.text}`;
    }
  }
  return "<module>";
}

function shownThreadReads(program: ts.Program, files: readonly string[]): ShownThreadRead[] {
  const checker = program.getTypeChecker();
  const wanted = new Set(files.map(tsPath));
  const reads: ShownThreadRead[] = [];
  for (const source of program.getSourceFiles()) {
    if (!wanted.has(source.fileName)) continue;
    const note = (node: ts.Node) => reads.push({
      file: relative(ROOT, source.fileName).split(sep).join("/"),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      fn: enclosingFunction(node),
    });
    const isWrite = (node: ts.Node) => ts.isBinaryExpression(node.parent) && node.parent.left === node &&
      node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === "threadId") {
        if (isRoomThreadId(checker.getSymbolAtLocation(node.name)) && !isWrite(node)) note(node);
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "threadId") {
        if (isRoomThreadId(checker.getSymbolAtLocation(node.argumentExpression)) && !isWrite(node)) note(node);
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
        const name = node.propertyName ?? node.name;
        if (ts.isIdentifier(name) && name.text === "threadId" &&
          isRoomThreadId(checker.getTypeAtLocation(node.parent).getProperty("threadId"))) note(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return reads;
}

describe("only allowlisted functions read a room's shown thread", () => {
  let program: ts.Program;
  let serverFiles: string[];

  beforeAll(() => {
    const config = ts.getParsedCommandLineOfConfigFile(join(ROOT, "tsconfig.server.json"), {}, {
      ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
    })!;
    serverFiles = config.fileNames.map(tsPath).filter((file) => file.includes("/server/") &&
      !/\.(test|e2e\.test)\.ts$/.test(file) && !file.includes("/server/testing/"));
    program = ts.createProgram({ rootNames: [...serverFiles, FIXTURE], options: config.options });
  }, 120_000);

  it("finds no read outside the allowlist", () => {
    const reads = shownThreadReads(program, serverFiles);
    const outside = reads.filter((read) => !SHOWN_THREAD_READERS[read.file]?.[read.fn]);
    expect(outside.map((read) => `${read.file}:${read.line} in ${read.fn}: a room's shown thread is not a dispatch target; name the thread, or use shownThreadForLegacyClient at the owner's HTTP ingress`)).toEqual([]);
    // An entry that no longer reads anything comes off the list.
    const used = new Set(reads.map((read) => `${read.file}#${read.fn}`));
    const stale = Object.entries(SHOWN_THREAD_READERS).flatMap(([file, fns]) => Object.keys(fns).map((fn) => `${file}#${fn}`)).filter((entry) => !used.has(entry));
    expect(stale).toEqual([]);
  }, 120_000);

  it("fails on a new fallback with its file, line and function", () => {
    expect(shownThreadReads(program, [FIXTURE])).toEqual([
      { file: "server/testing/room-thread-fallback.fixture.ts", line: 7, fn: "dispatchIntoWhateverIsShown" },
      { file: "server/testing/room-thread-fallback.fixture.ts", line: 11, fn: "readsThroughDestructuring" },
    ]);
  });
});
