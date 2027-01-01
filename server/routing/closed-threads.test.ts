// Plan open point 8: a closed room thread is read-only for bots. One check,
// roomThreadWritable (room-threads.ts), and every bot path into a room thread
// asks it. This static test lists those paths in the source and fails when a
// path skips the check, or when a new internal route appears that nobody has
// placed on one side or the other.
//
// The behaviour of each path is tested where it lives: room-threads.test.ts
// (the check, card edits, closing cancels queued work), room-handoffs.test.ts
// (what closing cancels), room-thread-runs.test.ts (delegate), and
// closed-threads.e2e.test.ts (the tools, the owner's message, queued asks).
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(SERVER, path), "utf8");
const runtime = read("runtime.ts");
/** routing/delegate-internal.ts holds route_preview, delegate and
 * submit_result, called from runtime.ts's internal block. */
const delegateInternal = read("routing/delegate-internal.ts");
const chiefThreadControl = read("routes/chief-thread-control.ts");
/** request-auth.ts says which capability a path under /api/internal/ needs. */
const requestAuth = read("request-auth.ts");

/** The source of a function declared as `function name(` or `async function
 * name(`, up to the next top-level declaration. */
function functionBody(source: string, name: string): string {
  const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
  if (start < 0) throw new Error(`no function ${name}`);
  const rest = source.slice(start + 1);
  const end = rest.search(/^(?:export )?(?:async )?function |^const |^let |^\/\*\* /m);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}

/** The handler of one internal route in runtime.ts: from its POST test
 * (else its first test) to the first test of a different internal route. */
function routeBlock(route: string): string {
  const post = runtime.indexOf(`method === "POST" && path === "${route}"`);
  const start = post >= 0 ? post : runtime.indexOf(`path === "${route}"`);
  if (start < 0) throw new Error(`no handler for ${route}`);
  const other = /path === "(\/api\/internal\/[\w/-]+)"/g;
  other.lastIndex = start;
  for (let match = other.exec(runtime); match; match = other.exec(runtime)) {
    if (match[1] !== route) return runtime.slice(start, match.index);
  }
  return runtime.slice(start);
}

const CHECK = "roomThreadWriteCheck(";

/** Every internal route a bot calls, and how it stands to a closed room
 * thread. A route that names a room thread as its target is `guarded`: its
 * handler asks the check. The others never write into a room thread other
 * than the calling turn's own conversation, and no turn runs in a closed
 * thread (runGroupMemberTurn refuses it, and closing waits for running
 * turns), so a call from one cannot happen. */
const INTERNAL_ROUTES: Record<string, { guarded: true } | { guarded: false; why: string }> = {
  "/api/internal/coordinate-bots": { guarded: true },
  "/api/internal/post-to-room": { guarded: true },
  "/api/internal/delegate": { guarded: false, why: "checkDelegateSource asks roomThreadWritable (asserted below)" },
  "/api/internal/room-targets": { guarded: false, why: "lists targets; writes nothing" },
  "/api/internal/rooms": { guarded: false, why: "lists rooms; writes nothing" },
  "/api/internal/route-preview": { guarded: false, why: "reads the router; writes nothing" },
  "/api/internal/runs/list": { guarded: false, why: "reads run records; writes nothing" },
  "/api/internal/runs/get": { guarded: false, why: "reads run records; writes nothing" },
  "/api/internal/create-room": { guarded: false, why: "a new room, whose first thread is open" },
  "/api/internal/manage-room": { guarded: false, why: "room settings and members, no thread message or turn" },
  "/api/internal/retry-thread": { guarded: false, why: "refuses every room thread" },
  "/api/internal/stop-thread": { guarded: false, why: "stops work; starts none" },
  "/api/internal/cancel-request": { guarded: false, why: "cancels the caller's own request" },
  "/api/internal/delegated-run/result": { guarded: false, why: "a worker's result for its run; the room card records work begun while the thread was open and starts no turn" },
  "/api/internal/ask-bot": { guarded: false, why: "a bot's one-to-one thread, never a room" },
  "/api/internal/delegate-bot": { guarded: false, why: "a bot's one-to-one thread, never a room" },
  "/api/internal/threads": { guarded: false, why: "a bot's own one-to-one threads" },
  "/api/internal/agents": { guarded: false, why: "lists bots" },
  "/api/internal/hook": { guarded: false, why: "the calling turn's own engine hook" },
  "/api/internal/tool-result": { guarded: false, why: "the calling turn's own conversation" },
  "/api/internal/options-card": { guarded: false, why: "the calling turn's own conversation" },
  "/api/internal/attach-file": { guarded: false, why: "the calling turn's own conversation" },
  "/api/internal/voice-note": { guarded: false, why: "the calling turn's own conversation" },
  "/api/internal/request-credential": { guarded: false, why: "the calling turn's own conversation" },
  "/api/internal/connections/": { guarded: false, why: "the calling bot's own apps, reached for the turn that calls; no thread message or turn" },
  "/api/internal/connectors/": { guarded: false, why: "the calling turn's connectors" },
  "/api/internal/connectors/mcp": { guarded: false, why: "the calling turn's connectors" },
  "/api/internal/connectors/request": { guarded: false, why: "a request card in the calling turn's own conversation" },
  "/api/internal/data/mcp": { guarded: false, why: "the calling bot's own data; a shown card goes to the calling turn's own conversation" },
  "/api/internal/browser/mcp": { guarded: false, why: "the calling turn's browser" },
  "/api/internal/computer-control": { guarded: false, why: "the calling turn's computer" },
  "/api/internal/computer/mcp": { guarded: false, why: "the calling turn's computer" },
  "/api/internal/computer/select": { guarded: false, why: "the calling turn's computer" },
  "/api/internal/shared-computers": { guarded: false, why: "the calling turn's computers" },
  "/api/internal/vm-exec": { guarded: false, why: "the calling turn's computer" },
  "/api/internal/phone/claim": { guarded: false, why: "the calling turn's phone" },
  "/api/internal/memory": { guarded: false, why: "the bot's memory" },
  "/api/internal/memory/log": { guarded: false, why: "the bot's memory" },
  "/api/internal/team-memory": { guarded: false, why: "team memory, not a thread" },
  "/api/internal/session-search": { guarded: false, why: "reads sessions" },
  "/api/internal/session-read": { guarded: false, why: "reads sessions" },
  "/api/internal/skills": { guarded: false, why: "skills" },
  "/api/internal/skills/stage": { guarded: false, why: "skills" },
  "/api/internal/routines": { guarded: false, why: "routines; a room goal starts through startGroupTurn, which refuses a closed thread" },
  "/api/internal/routine-requests": { guarded: false, why: "a request card in the calling turn's own conversation" },
  "/api/internal/profile-requests": { guarded: false, why: "a request card in the calling turn's own conversation" },
  "/api/internal/model-requests": { guarded: false, why: "a request card in the calling turn's own conversation" },
  "/api/internal/team-setup-catalog": { guarded: false, why: "reads the catalog" },
  "/api/internal/team-setup-requests": { guarded: false, why: "a request card in the calling turn's own conversation" },
  "/api/internal/bot-deletion-requests": { guarded: false, why: "a request card in the calling turn's own conversation" },
  "/api/internal/create-bot": { guarded: false, why: "a new bot" },
  "/api/internal/mcp-servers": { guarded: false, why: "the bot's servers" },
  "/api/internal/helpers": { guarded: false, why: "small jobs for the calling turn, answered to that turn alone; no thread message or turn" },
  "/api/internal/run-checks": { guarded: false, why: "runs the project's own commands in the caller's run's workspace and keeps their evidence; no thread message or turn" },
  "/api/internal/integrate": { guarded: false, why: "Hattera merges the caller's finished slices into an integration workspace and runs its checks; no thread message or turn" },
  "/api/internal/propose-checks": { guarded: false, why: "stores the caller's proposed check commands for the owner and notifies the owner; no thread message or turn" },
  "/api/internal/request-review": { guarded: false, why: "Hattera queues the review of work the caller already delegated (as a run's end does); no thread message or turn" },
};

describe("a closed room thread is read-only for bots (plan open point 8)", () => {
  it("every internal route is placed: a new one must say how it stands to a closed thread", () => {
    const found = new Set([runtime, delegateInternal, chiefThreadControl, requestAuth].flatMap((source) => [...source.matchAll(/"(\/api\/internal\/[\w/-]+)"/g)].map((match) => match[1]!))
      .filter((route) => route !== "/api/internal/"));
    expect([...found].filter((route) => !(route in INTERNAL_ROUTES)), "unplaced internal routes").toEqual([]);
    expect(Object.keys(INTERNAL_ROUTES).filter((route) => !found.has(route)), "routes listed here that the server no longer has").toEqual([]);
  });

  it.each(Object.entries(INTERNAL_ROUTES).filter(([, place]) => place.guarded).map(([route]) => route))("%s asks the check before it writes", (route) => {
    const block = routeBlock(route);
    expect(block).toContain(CHECK);
    // The check comes before anything is queued or posted.
    const firstWrite = Math.min(...["roomHandoffs.enqueue(", "store.appendMessage("].map((write) => block.indexOf(write)).filter((at) => at >= 0));
    expect(block.indexOf(CHECK)).toBeLessThan(firstWrite);
  });

  it("every route where a bot names a room thread (botRoomThread) asks the check", () => {
    const named = [...runtime.matchAll(/botRoomThread\(/g)].length;
    const guarded = Object.entries(INTERNAL_ROUTES).filter(([, place]) => place.guarded)
      .filter(([route]) => routeBlock(route).includes("botRoomThread(")).length;
    expect(named).toBe(guarded);
  });

  it("post_to_room asks again after a peer approval card, which may stay open while the owner closes the thread", () => {
    const block = routeBlock("/api/internal/post-to-room");
    const approval = block.indexOf("requestPeerApproval(");
    expect(approval).toBeGreaterThan(0);
    expect(block.indexOf(CHECK, approval)).toBeGreaterThan(approval);
  });

  it("no bot turn starts in a closed thread: runGroupMemberTurn asks before the turn takes the thread", () => {
    // Every room turn runs here: a responder, a chained @mention, a room
    // hand-off and a requester's resume, a goal step, a resume after a
    // connector, computer, secret or team-setup grant.
    const body = functionBody(runtime, "runGroupMemberTurn");
    expect(body).toContain(`${CHECK}threadId)`);
    expect(body.indexOf(CHECK)).toBeLessThan(body.indexOf("revokeEarlierTurnCapabilities("));
    expect(body.indexOf(CHECK)).toBeLessThan(body.indexOf("roomTurnPlanFor("));
  });

  it("no room hand-off is sent into, or started or resumed in, a closed thread", () => {
    const hooks = runtime.slice(runtime.indexOf("const roomHandoffs = new RoomHandoffs("));
    const validate = hooks.slice(hooks.indexOf("validate:"), hooks.indexOf("busy:"));
    // validate runs when a request is sent (enqueue) and before each node
    // starts or resumes (tick), so a queued ask or a lead's resume in a
    // thread closed meanwhile ends with the reason, told to its requester.
    expect(validate).toContain(CHECK);
    expect(validate).toMatch(/node\.status === "queued" \|\| node\.status === "resume"/);
  });

  it("closing cancels the thread's queued hand-offs, and the host counts only running work as live", () => {
    const host = runtime.slice(runtime.indexOf("const roomThreadHost: RoomThreadHost = {"));
    expect(host.slice(0, host.indexOf("postActivity:"))).toMatch(/working: [^\n]*roomHandoffs\.runningIn\(/);
    // Closing drops the thread's held lead wakes too (a closed thread is read-only).
    const cancelQueued = host.slice(host.indexOf("cancelQueued:"), host.indexOf("postActivity:"));
    expect(cancelQueued).toContain("roomHandoffs.cancelNotStarted(");
    expect(cancelQueued).toContain("dropRoomLeadWakes(threadId)");
    expect(functionBody(read("routing/room-threads.ts"), "closeThread")).toContain("host.cancelQueued(");
  });

  it("the owner's message into a closed thread is refused (reopen it first), before it is stored or queued", () => {
    const start = functionBody(runtime, "startGroupTurn");
    expect(start).toContain(`${CHECK}threadId, "owner")`);
    expect(start.indexOf(CHECK)).toBeLessThan(start.indexOf("store.appendMessage("));
    const send = runtime.slice(runtime.indexOf("const ownsTarget = roomOwnsThread(current, threadId);"));
    expect(send.indexOf(CHECK)).toBeGreaterThan(0);
    expect(send.indexOf(CHECK)).toBeLessThan(send.indexOf("queueChannelMessage("));
    expect(send.indexOf(CHECK)).toBeLessThan(send.indexOf("store.appendMessage("));
  });

  it("the lead's thread tools and delegate share the check", () => {
    const threads = read("routing/room-threads.ts");
    expect(functionBody(threads, "editCard")).toContain("requireWritableThread(");
    expect(functionBody(threads, "requireWritableThread")).toContain("roomThreadWritable(");
    const discussions = read("routing/discussions.ts");
    expect(functionBody(discussions, "workThread")).toContain("requireWritableThread(");
    expect(functionBody(discussions, "closeDiscussion")).toContain("workThread(");
    expect(functionBody(read("routing/room-thread-runs.ts"), "checkDelegateSource")).toContain("roomThreadWritable(");
    const delegate = delegateInternal.slice(delegateInternal.indexOf("async function delegate("), delegateInternal.indexOf("async function submitResult("));
    expect(delegate).toContain("checkDelegateSource(");
    expect(delegateInternal).toMatch(/path === "\/api\/internal\/delegate"\) return delegate\(/);
    // create_room_thread opens a new, open thread; closed threads do not
    // count toward the room's cap.
    expect(functionBody(threads, "openWorkThreads")).toContain('record.status === "open"');
  });

  it("the check lives in one place: no other routing module reads a thread's closed status", () => {
    const dir = join(SERVER, "routing");
    const readers = readdirSync(dir)
      .filter((name) => name.endsWith(".ts") && !name.includes(".test.") && name !== "room-threads.ts")
      .filter((name) => /status [!=]== "(?:closed|open)"/.test(readFileSync(join(dir, name), "utf8")));
    expect(readers).toEqual([]);
    expect(runtime).not.toMatch(/\.status [!=]== "closed"/);
  });
});
