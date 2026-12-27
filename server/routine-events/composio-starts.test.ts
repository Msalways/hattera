// Starts over a person's own Composio project, with an invented service: two
// apps that do not exist, and two people in one project. Nothing leaves this
// process.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppStart } from "../../shared/routine-starts.ts";
import { openHdb } from "../hdb/open.ts";
import { RoutineManager } from "../routines.ts";
import type { LineSocket } from "./composio-line.ts";
import { ComposioStarts, type CatchUpBy, type OwnProject } from "./composio-starts.ts";
import type { FoundEvent, Watch } from "./source.ts";
import { RoutineEventStore } from "./store.ts";
import { RoutineWatcher } from "./watcher.ts";

const MINUTE = 60_000;
const begun = Date.UTC(2026, 11, 1, 8);
const undo: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ now: begun }); });
afterEach(() => { for (const one of undo.splice(0).reverse()) one(); vi.useRealTimers(); });

class InventedSocket implements LineSocket {
  readonly url: string;
  readonly sent: { event: string; data: Record<string, unknown> }[] = [];
  private readonly on_ = new Map<string, (data?: unknown) => void>();
  constructor(url: string) { this.url = url; }
  on(event: string, listener: (data?: unknown) => void) { this.on_.set(event, listener); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  terminate() {}
  tell(event: string, data: unknown, channel?: string) { this.on_.get("message")!(JSON.stringify({ event, data: typeof data === "string" ? data : JSON.stringify(data), channel })); }
  drop() { this.on_.get("close")!(); }
}

const TYPES = [
  // One described as a JSON schema, one by naming each thing.
  { slug: "POSTBOX_NEW_MAIL", name: "New Mail Trigger", toolkit: { slug: "postbox", name: "Postbox" },
    config: { type: "object", properties: { folder: { type: "string", title: "Folder", enum: ["inbox", "bills"] }, words: { type: "array", items: { type: "string" } }, odd: { type: "object" } }, required: ["folder"] },
    payload: { type: "object", properties: { message_id: { type: "string" }, subject: { type: ["string", "null"] }, sent: { type: "string", format: "date-time" }, to: { type: "array", items: { type: "string", format: "email" } }, raw: { type: "object" } } } },
  { slug: "CODEHOST_REQUEST_OPENED", name: "Request Opened", toolkit: { slug: "codehost", name: "Code Host" },
    config: { project: { type: "string", required: true }, drafts: { type: "boolean" } },
    payload: { number: { type: "integer" }, title: { type: "string" }, branch: { type: "string" }, draft: { type: "boolean" } } },
  { slug: "CODEHOST_NEEDS_MORE", name: "Needs more", toolkit: { slug: "codehost", name: "Code Host" }, config: { rule: { type: "object", required: true } }, payload: {} },
];

/** The service, as far as it is used: what it holds, and what it was asked. */
class InventedService {
  accounts = [
    { id: "ca_mail", status: "ACTIVE", user_id: "me", alias: "work", toolkit: { slug: "postbox" } },
    { id: "ca_code", status: "ACTIVE", user_id: "me", alias: null, toolkit: { slug: "codehost" } },
    { id: "ca_other", status: "ACTIVE", user_id: "someone-else", alias: null, toolkit: { slug: "postbox" } },
  ];
  triggers = new Map<string, { id: string; account: string; name: string; config: string; disabled_at: string | null }>();
  asked: { method: string; path: string; key: string | null; body?: Record<string, any> }[] = [];
  sockets: InventedSocket[] = [];
  refuse: ((path: string) => Response | null) | null = null;
  auto = true;
  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input)), method = init?.method ?? "GET", path = url.pathname.replace("/api/v3.1", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.asked.push({ method, path, key: new Headers(init?.headers).get("x-api-key"), ...(body ? { body } : {}) });
    const refused = this.refuse?.(path);
    if (refused) return refused;
    const list = (items: unknown[]) => {
      // One on each page, so that every reader has to turn pages.
      const at = Number(url.searchParams.get("cursor") ?? 0);
      return Response.json({ items: items.slice(at, at + 1), next_cursor: at + 1 < items.length ? String(at + 1) : null });
    };
    if (path.endsWith("/realtime/credentials")) return Response.json({ pusher_key: "abc123", pusher_cluster: "eu1", project_id: "pr_1" });
    if (path.endsWith("/realtime/auth")) return Response.json({ auth: `leave:${body.socket_id}` });
    if (path === "/connected_accounts") return list(this.accounts);
    if (path === "/triggers_types") return list(TYPES.filter(({ toolkit }) => url.searchParams.get("toolkit_slugs")!.split(",").includes(toolkit.slug)));
    if (path === "/trigger_instances/active") return list([...this.triggers.values()].filter((one) => one.account === url.searchParams.get("connected_account_ids")
      && (url.searchParams.get("trigger_names") ?? one.name) === one.name && (url.searchParams.get("show_disabled") === "true" || !one.disabled_at)));
    const upsert = /^\/trigger_instances\/([^/]+)\/upsert$/.exec(path);
    if (upsert) {
      const config = JSON.stringify(body.trigger_config), name = upsert[1]!, account = body.connected_account_id;
      let one = [...this.triggers.values()].find((other) => other.name === name && other.account === account && other.config === config);
      if (!one) this.triggers.set(`ti_${this.triggers.size + 1}`, one = { id: `ti_${this.triggers.size + 1}`, account, name, config, disabled_at: null });
      one.disabled_at = null;
      return Response.json({ trigger_id: one.id }, { status: 201 });
    }
    const manage = /^\/trigger_instances\/manage\/([^/]+)$/.exec(path);
    if (manage && method === "DELETE") return this.triggers.delete(manage[1]!) ? Response.json({}) : new Response("", { status: 404 });
    if (manage) { this.triggers.get(manage[1]!)!.disabled_at = "now"; return Response.json({}); }
    return new Response("", { status: 500 });
  };
  open = (url: string): LineSocket => {
    const socket = new InventedSocket(url);
    this.sockets.push(socket);
    if (this.auto) queueMicrotask(() => void this.up(socket));
    return socket;
  };
  async up(socket = this.sockets.at(-1)!) {
    socket.tell("pusher:connection_established", { socket_id: "12.34", activity_timeout: 120 });
    await settle();
    if (socket.sent.some(({ event }) => event === "pusher:subscribe")) socket.tell("pusher_internal:subscription_succeeded", "{}", CHANNEL);
    await settle();
  }
  tell(message: unknown, socket = this.sockets.at(-1)!) { socket.tell("trigger_to_client", message as object, CHANNEL); }
}
const CHANNEL = "private-pr_1_triggers";
const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
const soon = () => new AbortController().signal;

const mail: AppStart = { kind: "app", id: "mail", app: "postbox", connection: "composio:ca_mail", start: "POSTBOX_NEW_MAIL", settings: { folder: "inbox" } };
const request: AppStart = { kind: "app", id: "request", app: "codehost", connection: "composio:ca_code", start: "CODEHOST_REQUEST_OPENED", settings: { project: "web" } };
const watchOf = (start: AppStart, routineId = "r1"): Watch => ({ routineId, key: start.id, start });
const told = (trigger: string, account: string, data: Record<string, unknown>, more: { id?: string; user?: string | null } = {}) => ({
  id: more.id ?? "msg_1", type: "composio.trigger.message", timestamp: new Date(begun).toISOString(), data,
  metadata: { log_id: "log_1", trigger_slug: "X", trigger_id: trigger, connected_account_id: account, auth_config_id: "ac_1", ...(more.user === undefined ? { user_id: "me" } : { user_id: more.user }) },
});

function source(by?: CatchUpBy) {
  const service = new InventedService(), arrived: { watch: string; events: FoundEvent[] }[] = [];
  const h = { service, arrived, back: 0, project: { apiKey: "ak_own", userId: "me" } as OwnProject | null, made: undefined as unknown as ComposioStarts };
  /** As after a new start of Hattera. */
  const make = () => {
    h.made = new ComposioStarts({ project: () => h.project, base: () => "https://composio.invented/api/v3.1", fetch: service.fetch as typeof fetch, open: service.open, ...(by ? { catchUpBy: () => by } : {}) });
    h.made.listen({ arrived: (watch, events) => arrived.push({ watch: watch.routineId, events }), interrupted: () => { h.back++; } });
  };
  make();
  undo.push(() => h.made.close());
  return Object.assign(h, { make });
}

describe("what can be started from", () => {
  it("is every start of the person's own connections, in the words and kinds of the form", async () => {
    const h = source(), offers = await h.made.starts(soon());
    expect(offers.map(({ connection, start }) => [connection, start])).toEqual([["composio:ca_mail", "POSTBOX_NEW_MAIL"], ["composio:ca_code", "CODEHOST_REQUEST_OPENED"]]);
    expect(offers[0]).toEqual({
      app: "postbox", appName: "Postbox", connection: "composio:ca_mail", account: "work", start: "POSTBOX_NEW_MAIL", words: "New Mail", looks: false,
      settings: [{ key: "folder", words: "Folder", kind: "text", required: true, choices: [{ value: "inbox", words: "inbox" }, { value: "bills", words: "bills" }] }, { key: "words", words: "Words", kind: "words", required: false }],
      fields: [{ key: "message_id", words: "Message id", kind: "text", identifier: true }, { key: "subject", words: "Subject", kind: "text" }, { key: "sent", words: "Sent", kind: "time" }, { key: "to", words: "To", kind: "people" }],
    });
    // A title or a branch can be called anything, so neither names one thing.
    expect(offers[1]!.fields.filter(({ identifier }) => identifier).map(({ key }) => key)).toEqual(["number"]);
    expect(offers[1]!.settings).toEqual([{ key: "project", words: "Project", kind: "text", required: true }, { key: "drafts", words: "Drafts", kind: "yes-no", required: false }]);
  });

  it("is nothing without an own key, and then nothing is asked and no line is opened", async () => {
    const h = source();
    h.project = null;
    expect(await h.made.starts(soon())).toEqual([]);
    await expect(h.made.begin(watchOf(mail), soon())).rejects.toMatchObject({ why: "signed-out" });
    expect(h.made.health(watchOf(mail))).toBe("signed-out");
    expect([h.service.asked, h.service.sockets]).toEqual([[], []]);
  });
});

describe("a watch over the line", () => {
  it("opens the line of the project with the person's key, and then asks for the events", async () => {
    const h = source();
    expect(await h.made.begin(watchOf(mail), soon())).toMatchObject({ events: [] });
    expect(h.service.sockets.map(({ url }) => url)).toEqual(["wss://ws-eu1.pusher.com/app/abc123?protocol=7&client=hattera&version=1"]);
    expect(h.service.sockets[0]!.sent).toEqual([{ event: "pusher:subscribe", data: { channel: CHANNEL, auth: "leave:12.34" } }]);
    expect(h.service.asked.every(({ key }) => key === "ak_own")).toBe(true);
    expect(h.service.asked.at(-1)).toMatchObject({ method: "POST", path: "/trigger_instances/POSTBOX_NEW_MAIL/upsert", body: { user_id: "me", connected_account_id: "ca_mail", trigger_config: { folder: "inbox" } } });
    expect(h.made.health(watchOf(mail))).toBeNull();
    h.service.tell(told("ti_1", "ca_mail", { message_id: "m1", subject: "Hello", to: "ada@inside.example", raw: { a: 1 }, extra: "x" }));
    expect(h.arrived).toEqual([{ watch: "r1", events: [{ key: "msg_1", at: begun, fields: { message_id: "m1", subject: "Hello", to: ["ada@inside.example"] } }] }]);
  });

  it("takes only what names this person and this connection, in either form, and says nothing of the rest", async () => {
    const h = source(), said = (["log", "info", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    undo.push(() => said.forEach((one) => one.mockRestore()));
    await h.made.begin(watchOf(mail), soon());
    const secret = { subject: "for someone else" };
    const older = (more: Record<string, unknown>) => ({ type: "postbox_new_mail", timestamp: new Date(begun).toISOString(), log_id: "log_2", data: { connection_id: "u1", connection_nano_id: "ca_mail", trigger_nano_id: "ti_1", trigger_id: "u2", user_id: "me", subject: "Older", ...more } });
    for (const message of [
      told("ti_1", "ca_mail", secret, { user: "someone-else" }), told("ti_1", "ca_other", secret), told("ti_1", "ca_other", secret, { user: "someone-else" }),
      told("ti_1", "ca_mail", secret, { user: null }), told("ti_1", "ca_mail", secret, { user: "" }), told("ti_1", "", secret), told("ti_9", "ca_mail", secret),
      { ...told("ti_1", "ca_mail", secret), metadata: undefined }, { ...told("ti_1", "ca_mail", secret), type: "composio.connected_account.expired" },
      older({ user_id: null }), older({ user_id: "someone-else" }), older({ connection_nano_id: "ca_other" }),
      { trigger_name: "postbox_new_mail", trigger_id: "ti_1", connection_id: "ca_mail", log_id: "log_1", payload: secret }, "not even JSON", null, [],
    ]) h.service.tell(message);
    expect(h.arrived).toEqual([]);
    expect(said.flatMap((one) => one.mock.calls)).toEqual([]);
    h.service.tell(older({}));
    expect(h.arrived[0]!.events).toEqual([{ key: "log_2", at: begun, fields: { subject: "Older" } }]);
  });

  it("puts a long message together again, in whatever order it comes", async () => {
    const h = source();
    await h.made.begin(watchOf(request), soon());
    const text = JSON.stringify(told("ti_1", "ca_code", { number: 7, title: "x".repeat(50) })), socket = h.service.sockets[0]!;
    const parts = [text.slice(0, 40), text.slice(40, 90), text.slice(90)];
    for (const index of [2, 0, 0, 1]) socket.tell("chunked-trigger_to_client", { id: "m", index, chunk: parts[index], final: index === 2 }, CHANNEL);
    expect(h.arrived.map(({ events }) => events[0]!.fields.number)).toEqual([7]);
    // The rest of this one never comes: something was missed, and that is said.
    socket.tell("chunked-trigger_to_client", { id: "half", index: 0, chunk: "{", final: false }, CHANNEL);
    vi.setSystemTime(begun + 2 * MINUTE);
    socket.tell("chunked-trigger_to_client", { id: "next", index: 0, chunk: "{}", final: true }, CHANNEL);
    expect(h.back).toBe(1);
    // Nor does a flood of halves stay: the oldest go, and that is said too.
    for (let at = 0; at <= 100; at++) socket.tell("chunked-trigger_to_client", { id: `h${at}`, index: 0, chunk: "{", final: false }, CHANNEL);
    expect(h.back).toBe(2);
  });

  it("opens the line again after it broke, a little later each time, and has everything caught up on", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    h.service.auto = false;
    h.service.sockets[0]!.drop();
    expect(h.made.health(watchOf(mail))).toBe("unreachable");
    for (const [wait, open] of [[999, 1], [1, 2]] as const) { await vi.advanceTimersByTimeAsync(wait); expect(h.service.sockets).toHaveLength(open); }
    h.service.sockets[1]!.drop();
    for (const [wait, open] of [[1_999, 2], [1, 3]] as const) { await vi.advanceTimersByTimeAsync(wait); expect(h.service.sockets).toHaveLength(open); }
    // Words from a line that is given up on count for nothing.
    h.service.tell(told("ti_1", "ca_mail", { subject: "old line" }), h.service.sockets[0]!);
    expect([h.back, h.arrived.length]).toEqual([0, 0]);
    await h.service.up();
    expect(h.back).toBe(1);
    expect(h.made.health(watchOf(mail))).toBeNull();
  });

  it("notices a line that is dead and says nothing", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    h.service.auto = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.service.sockets[0]!.sent.at(-1)).toMatchObject({ event: "pusher:ping" });
    h.service.sockets[0]!.tell("pusher:pong", {});
    await vi.advanceTimersByTimeAsync(119_000);
    expect(h.made.health(watchOf(mail))).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000 + 30_000);
    expect(h.made.health(watchOf(mail))).toBe("unreachable");
  });

  it("says why it cannot watch, in the forms the screen has words for", async () => {
    const h = source(), refuse = (part: string, status: number, headers = {}) => { h.service.refuse = (path) => path.includes(part) ? new Response("secret of the service", { status, headers }) : null; };
    const begin = () => h.made.begin(watchOf(mail), soon());
    refuse("connected_accounts", 401);
    await expect(begin()).rejects.toMatchObject({ why: "signed-out" });
    refuse("upsert", 429, { "retry-after": "7" });
    await expect(begin()).rejects.toMatchObject({ why: "busy", retryAfterMs: 7_000 });
    refuse("upsert", 422);
    await expect(begin()).rejects.toMatchObject({ why: "refused" });
    h.made.close();
    refuse("credentials", 503);
    await expect(begin()).rejects.toMatchObject({ why: "unreachable" });
    h.service.refuse = null;
    h.service.accounts[0]!.status = "EXPIRED";
    await expect(begin()).rejects.toMatchObject({ why: "signed-out" });
    h.service.accounts.shift();
    await expect(begin()).rejects.toMatchObject({ why: "gone" });
    // Not one of theirs, whatever the routine says.
    await expect(h.made.begin(watchOf({ ...mail, connection: "composio:ca_other" }), soon())).rejects.toMatchObject({ why: "gone" });
  });

  it("notices now and then that it was turned off over there, and asks for it again", async () => {
    const h = source();
    const { bookmark } = await h.made.begin(watchOf(mail), soon());
    expect(h.made.health(watchOf(mail))).toBeNull();
    h.service.triggers.get("ti_1")!.disabled_at = "now";
    vi.setSystemTime(begun + 31 * MINUTE);
    h.made.health(watchOf(mail));
    await settle();
    expect(h.made.health(watchOf(mail))).toBe("gone");
    await h.made.catchUp(watchOf(mail), bookmark, soon());
    expect(h.made.health(watchOf(mail))).toBeNull();
    expect(h.service.triggers.get("ti_1")!.disabled_at).toBeNull();
  });

  it("lets go of a project that is not the one in use any more", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    // The same name in another project is not the same person.
    h.project = { apiKey: "ak_new", userId: "me" };
    h.service.tell(told("ti_1", "ca_mail", { subject: "x" }));
    expect(h.arrived).toEqual([]);
    h.project = { apiKey: "ak_new", userId: "me-too" };
    expect(h.made.health(watchOf(mail))).toBe("unreachable");
    h.service.tell(told("ti_1", "ca_mail", { subject: "x" }));
    expect(h.arrived).toEqual([]);
    h.service.accounts = [{ ...h.service.accounts[0]!, user_id: "me-too" }];
    await h.made.catchUp(watchOf(mail), undefined, soon());
    expect(h.service.sockets).toHaveLength(2);
    expect(h.service.asked.at(-1)!.key).toBe("ak_new");
  });
});

describe("the end of a watch", () => {
  it("takes away what Hattera asked for, once nothing else uses it, and closes the line", async () => {
    const h = source();
    await h.made.begin(watchOf(mail, "r1"), soon());
    const { bookmark } = await h.made.begin(watchOf(mail, "r2"), soon());
    expect(h.service.triggers.size).toBe(1);
    await h.made.stop(watchOf(mail, "r1"), soon());
    expect(h.service.triggers.size).toBe(1);
    // Also when Hattera was started again in between.
    h.made.close();
    h.make();
    await h.made.stop({ ...watchOf(mail, "r2"), bookmark }, soon());
    expect(h.service.triggers.size).toBe(0);
    await h.made.stop(watchOf(mail, "r2"), soon());
  });

  it.each([["on", null], ["off", "before"]])("leaves one the person made themself as it was: %s", async (_how, disabled_at) => {
    const h = source();
    h.service.triggers.set("ti_own", { id: "ti_own", account: "ca_mail", name: "POSTBOX_NEW_MAIL", config: '{"folder":"inbox"}', disabled_at });
    await h.made.begin(watchOf(mail), soon());
    expect(h.service.triggers.get("ti_own")!.disabled_at).toBeNull();
    await h.made.stop(watchOf(mail), soon());
    expect(h.service.triggers.has("ti_own")).toBe(true);
    expect(Boolean(h.service.triggers.get("ti_own")!.disabled_at)).toBe(Boolean(disabled_at));
  });
});

describe("with a routine", () => {
  function routine(by?: CatchUpBy) {
    const h = source(by), dir = mkdtempSync(join(tmpdir(), "routine-composio-"));
    undo.push(() => rmSync(dir, { recursive: true, force: true }));
    const { db } = openHdb({ dataDir: dir, appVersion: "9.9.9" }), store = new RoutineEventStore(db), prompts: string[] = [];
    undo.push(() => db.close());
    let threads = 0;
    const watcher: RoutineWatcher = new RoutineWatcher({ store: () => store, sources: [h.made], manager: () => manager, onTrouble: () => {} });
    const manager: RoutineManager = new RoutineManager({
      file: join(dir, "routines.json"), emit: () => {}, botState: () => "ready", createTask: () => ({ threadId: `thread-${++threads}` }),
      startTurn: async (_bot, _thread, prompt) => { prompts.push(prompt); }, appProblem: (version) => watcher.problem(version), notWatching: (id) => watcher.notWatching(id),
      confinedPrompt: (run) => JSON.stringify((run.events ?? []).map((id) => store.event(id)?.fields)),
    });
    undo.push(() => watcher.stop());
    const round = async () => { await watcher.tick(); await settle(); };
    return { ...h, h, store, manager, watcher, prompts, round, files: () => readFileSync(join(dir, "routines.json"), "utf8") + JSON.stringify(db.prepare("SELECT * FROM routine_events").all()) };
  }
  const input = (start: AppStart, extra = {}) => ({ name: "Look", prompt: "Look at it.", botId: "bot-a", starts: [start], enabled: true, ...extra });

  it("starts for the person's own event once, and keeps nothing of anyone else's", async () => {
    const h = routine();
    await h.watcher.readOffers();
    const { id } = h.manager.create(input(request, { onlyIf: [{ field: "draft", kind: "yes-no", compare: "is", values: [false] }] }), { by: "person" });
    await h.round();
    h.service.tell(told("ti_1", "ca_code", { number: 8, title: "not for you", draft: false }, { id: "msg_x", user: "someone-else" }));
    for (let i = 0; i < 2; i++) h.service.tell(told("ti_1", "ca_code", { number: 7, title: "Tidy up", draft: false }));
    await settle();
    expect(h.prompts).toEqual(['[{"number":7,"title":"Tidy up","draft":false}]']);
    expect(h.store.list(id, 10)).toHaveLength(1);
    expect(h.files()).not.toContain("not for you");
    expect(h.files()).not.toContain("msg_x");
    expect(h.files()).not.toContain("ak_own");
  });

  it("says that something may be missing after the line was down, when there is no way to look", async () => {
    const h = routine();
    await h.watcher.readOffers();
    const { id } = h.manager.create(input(mail), { by: "person" });
    await h.round();
    expect(h.store.missedAt(id)).toBeUndefined();
    h.service.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    await h.round();
    expect(h.store.missedAt(id)).toBeGreaterThan(begun);
  });

  it("catches up by looking where it can, and leaves out what it has", async () => {
    const looked: number[] = [];
    const items = [{ message_id: "m1" }, { message_id: "m2" }];
    const h = routine({
      key: (data) => String(data.message_id),
      since: async (_start, at) => { looked.push(at); return items.map((item) => ({ key: item.message_id, at: Date.now(), fields: item })); },
    });
    await h.watcher.readOffers();
    const { id } = h.manager.create(input(mail), { by: "person" });
    await h.round();
    h.service.tell(told("ti_1", "ca_mail", { message_id: "m1" }));
    await settle();
    h.service.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    await h.round();
    expect(looked).toEqual([begun - 5 * MINUTE]);
    expect(h.store.missedAt(id)).toBeUndefined();
    expect(h.store.list(id, 10)).toHaveLength(2);
  });
});
