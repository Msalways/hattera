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
  ended = false;
  terminate() { this.ended = true; }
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
  /** Lines that are open now. */
  get lines() { return this.sockets.filter(({ ended }) => !ended).length; }
  /** Does the thing and then does not answer. */
  silent: ((path: string) => boolean) | null = null;
  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const answer = await this.answer(input, init);
    if (this.silent?.(new URL(String(input)).pathname)) throw new TypeError("fetch failed");
    return answer;
  };
  private answer = async (input: unknown, init?: RequestInit): Promise<Response> => {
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
      && (url.searchParams.get("trigger_names") ?? one.name) === one.name && (url.searchParams.get("show_disabled") === "true" || !one.disabled_at)).map((one) => ({ ...one, trigger_config: { ...JSON.parse(one.config), added: null } })));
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
    h.made.listen({ arrived: (watch, events) => arrived.push({ watch: watch.routineId, events }), interrupted: () => { h.back++; }, changed: () => {} });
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

  it("reads the form of older projects too, by the same rule, and does not take one event for two", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    const old = (subject: string, connection: object = {}) => ({ appName: "postbox", clientId: 1, payload: { subject }, originalPayload: {},
      metadata: { id: "uuid", nanoId: "ti_1", triggerName: "X", connection: { id: "uuid", connectedAccountNanoId: "ca_mail", clientUniqueUserId: "me", status: "ACTIVE", ...connection } } });
    for (const not of [{ clientUniqueUserId: "someone-else" }, { clientUniqueUserId: null }, { connectedAccountNanoId: "ca_other" }, { connectedAccountNanoId: undefined }]) h.service.tell(old("not yours", not));
    expect(h.arrived).toEqual([]);
    for (const subject of ["One", "One", "Two"]) h.service.tell(old(subject));
    const events = h.arrived.flatMap((one) => one.events);
    expect(events.map(({ at, fields }) => [at, fields.subject])).toEqual([[begun, "One"], [begun, "One"], [begun, "Two"]]);
    expect(new Set(events.map(({ key }) => key)).size).toBe(2);
    // The same again much later is another one.
    vi.setSystemTime(begun + 20 * MINUTE);
    h.service.tell(old("One"));
    expect(new Set(h.arrived.flatMap((one) => one.events).map(({ key }) => key)).size).toBe(3);
  });

  it("says so when what comes about its own start does not say whose it is", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    for (const other of [told("ti_9", "ca_mail", {}, { user: null }), { type: "composio.connected_account.expired", data: {} }, "x"]) h.service.tell(other);
    expect(h.made.health(watchOf(mail))).toBeNull();
    // Nor what names someone else, or one alone that does not say what it is about.
    for (let i = 0; i < 5; i++) h.service.tell({ type: "x", log_id: "l", timestamp: "t", data: { user_id: "someone-else", connection_nano_id: "ca_other" } });
    for (let i = 0; i < 2; i++) h.service.tell({ something: "new" });
    expect(h.made.health(watchOf(mail))).toBeNull();
    h.service.tell(told("ti_1", "ca_mail", {}));
    for (const [nameless, times] of [[told("ti_1", "ca_mail", {}, { user: null }), 1], [{ trigger_name: "x", trigger_id: "ti_1", connection_id: "ca_mail", payload: {} }, 1], [{ something: "new" }, 3]] as const) {
      for (let i = 0; i < times; i++) h.service.tell(nameless);
      expect(h.made.health(watchOf(mail))).toBe("changed");
      h.service.tell(told("ti_1", "ca_mail", {}));
      expect(h.made.health(watchOf(mail))).toBeNull();
    }
    for (let i = 0; i < 3; i++) h.service.tell({ something: "new" });
    vi.setSystemTime(begun + 25 * 60 * MINUTE);
    expect(h.made.health(watchOf(mail))).not.toBe("changed");
  });

  it("puts a long message together again, in whatever order it comes", async () => {
    const h = source();
    await h.made.begin(watchOf(request), soon());
    const text = JSON.stringify(told("ti_1", "ca_code", { number: 7, title: "x".repeat(50) })), socket = h.service.sockets[0]!;
    const parts = [text.slice(0, 40), text.slice(40, 90), text.slice(90)];
    for (const index of [2, 0, 0, 1]) socket.tell("chunked-trigger_to_client", { id: "m", index, chunk: parts[index], final: index === 2 }, CHANNEL);
    expect(h.arrived.map(({ events }) => events[0]!.fields.number)).toEqual([7]);
    // The rest of this one never comes: something was missed, and that is
    // said without another message.
    socket.tell("chunked-trigger_to_client", { id: "half", index: 0, chunk: "{", final: false }, CHANNEL);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.back).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.back).toBe(1);
    // Nor does a flood of halves stay: the oldest go, and that is said too.
    vi.setSystemTime(begun + 10 * MINUTE);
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

  it("goes on waiting longer for a line that comes up and breaks again, and does not have all caught up on each time", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    for (let at = 0; at < 10 * 60; at++) {
      if (h.made.health(watchOf(mail)) === null) h.service.sockets.at(-1)!.drop();
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
    }
    expect(h.service.sockets.length).toBeLessThan(18);
    expect(h.back).toBeLessThanOrEqual(3);
    // One that was up for long is opened again at once.
    await vi.advanceTimersByTimeAsync(61_000);
    await settle();
    expect(h.made.health(watchOf(mail))).toBeNull();
    for (let at = 0; at < 6; at++) { h.service.sockets.at(-1)!.tell("pusher:pong", {}); await vi.advanceTimersByTimeAsync(MINUTE); }
    const { length } = h.service.sockets;
    h.service.sockets.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.service.sockets).toHaveLength(length + 1);
  });

  it("does not trust a line that slept with the computer", async () => {
    const h = source(), { bookmark } = await h.made.begin(watchOf(mail), soon());
    vi.setSystemTime(begun + 60 * MINUTE);
    await h.made.catchUp(watchOf(mail), bookmark, soon());
    expect([h.service.sockets.length, h.service.lines]).toEqual([2, 1]);
  });

  it("is not asked for sooner because many want it", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    const credentials = () => h.service.asked.filter(({ path }) => path.endsWith("credentials")).length;
    h.service.refuse = (path) => path.endsWith("credentials") ? new Response("", { status: 429, headers: { "retry-after": "600" } }) : null;
    h.service.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(credentials()).toBe(2);
    for (let at = 0; at < 5; at++) await expect(h.made.begin(watchOf(request, `r${at}`), soon())).rejects.toMatchObject({ why: "busy", retryAfterMs: 600_000 });
    expect(credentials()).toBe(2);
    // Nor when nothing is watched, as after a new start of Hattera.
    h.made.close();
    h.make();
    for (let at = 0; at < 5; at++) await expect(h.made.begin(watchOf(request, `r${at}`), soon())).rejects.toMatchObject({ why: "busy" });
    expect(credentials()).toBe(3);
    // Another project is another matter.
    h.service.refuse = null;
    h.project = { apiKey: "ak_new", userId: "me" };
    await h.made.begin(watchOf(mail), soon());
    expect(credentials()).toBe(4);
  });

  it.each([[4_004, "busy"], [4_009, "changed"], [4_201, "unreachable"]])("knows what the line refuses with %i", async (code, why) => {
    const h = source();
    h.service.auto = false;
    const begin = h.made.begin(watchOf(mail), soon());
    begin.catch(() => {});
    await settle();
    h.service.sockets[0]!.tell("pusher:error", { code, message: "secret of the service" });
    await expect(begin).rejects.toMatchObject({ why });
  });

  it("is open only while something is watched, whatever went wrong", async () => {
    const h = source();
    h.service.refuse = (path) => path.endsWith("upsert") ? new Response("", { status: 422 }) : null;
    await expect(h.made.begin(watchOf(mail), soon())).rejects.toMatchObject({ why: "refused" });
    expect(h.service.lines).toBe(0);
    h.service.refuse = (path) => path.endsWith("credentials") ? new Response("", { status: 403 }) : null;
    await expect(h.made.begin(watchOf(mail), soon())).rejects.toMatchObject({ why: "refused" });
    const { length } = h.service.asked;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.service.asked).toHaveLength(length);
  });

  it("is closed when the person's own key goes", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    h.project = null;
    h.made.round();
    expect(h.service.lines).toBe(0);
    expect(h.made.health(watchOf(mail))).toBe("signed-out");
    const { length } = h.service.asked;
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.service.asked).toHaveLength(length);
  });

  it("is not opened any more by what was under way when Hattera stood still", async () => {
    const h = source(), begin = h.made.begin(watchOf(mail), soon());
    begin.catch(() => {});
    h.made.close();
    await expect(begin).rejects.toMatchObject({ why: "unreachable" });
    await settle();
    expect(h.service.lines).toBe(0);
    // And goes on afterwards.
    await h.made.begin(watchOf(mail), soon());
    expect(h.service.lines).toBe(1);
  });

  it("does not mix up two that ask for different things, if they were given the same", async () => {
    const h = source();
    await h.made.begin(watchOf(mail, "r1"), soon());
    h.service.triggers.get("ti_1")!.config = '{"folder":"bills"}';
    await expect(h.made.begin(watchOf({ ...mail, settings: { folder: "bills" } }, "r2"), soon())).rejects.toMatchObject({ why: "refused" });
    expect(h.made.health(watchOf(mail, "r1"))).toBe("gone");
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

  it("asks sooner again when it could not find out", async () => {
    const h = source();
    await h.made.begin(watchOf(mail), soon());
    h.made.health(watchOf(mail));
    h.service.triggers.get("ti_1")!.disabled_at = "now";
    h.service.refuse = (path) => path.endsWith("active") ? new Response("", { status: 503 }) : null;
    vi.setSystemTime(begun + 31 * MINUTE);
    h.made.health(watchOf(mail));
    await settle();
    h.service.refuse = null;
    vi.setSystemTime(begun + 37 * MINUTE);
    h.made.health(watchOf(mail));
    await settle();
    expect(h.made.health(watchOf(mail))).toBe("gone");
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

describe("one that Hattera did not hear about", () => {
  const own = () => ({ id: "ti_own", account: "ca_mail", name: "POSTBOX_NEW_MAIL", config: '{"folder":"inbox"}', disabled_at: null });
  /** It asks, the answer gets lost, and all that is left is what it noted. */
  const lost = async (h: ReturnType<typeof source>) => {
    let noted: string | undefined;
    h.service.silent = (path) => path.endsWith("upsert");
    await expect(h.made.begin(watchOf(mail), soon(), (bookmark) => { noted = bookmark; })).rejects.toMatchObject({ why: "unreachable" });
    h.service.silent = null;
    h.made.close();
    h.make();
    return { ...watchOf(mail), bookmark: noted! };
  };

  it("is taken away again", async () => {
    const h = source(), watch = await lost(h);
    expect(h.service.triggers.size).toBe(1);
    await h.made.stop(watch, soon());
    expect(h.service.triggers.size).toBe(0);
  });

  it("is known as its own when it begins again", async () => {
    const h = source(), watch = await lost(h);
    const { bookmark } = await h.made.begin(watch, soon());
    await h.made.stop({ ...watch, bookmark }, soon());
    expect(h.service.triggers.size).toBe(0);
  });

  it("is left alone when it was the person's, or when it is not certain which it is", async () => {
    const h = source();
    h.service.triggers.set("ti_own", own());
    await h.made.stop(await lost(h), soon());
    expect([...h.service.triggers.keys()]).toEqual(["ti_own"]);
    const other = source(), watch = await lost(other);
    other.service.triggers.set("ti_own", { ...own(), config: "{}" });
    await other.made.stop(watch, soon());
    expect(other.service.triggers.size).toBe(2);
  });

  it("is not looked for when Composio refused it, or long after", async () => {
    const h = source();
    let noted: string | undefined;
    const note = (bookmark: string) => { noted = bookmark; };
    h.service.refuse = (path) => path.endsWith("upsert") ? new Response("", { status: 422 }) : null;
    await expect(h.made.begin(watchOf(mail), soon(), note)).rejects.toMatchObject({ why: "refused" });
    h.service.refuse = null;
    h.service.triggers.set("ti_own", own());
    await h.made.stop({ ...watchOf(mail), bookmark: noted! }, soon());
    expect(h.service.triggers.size).toBe(1);
    // It begins again, and theirs is known as theirs.
    const { bookmark } = await h.made.begin({ ...watchOf(mail), bookmark: noted! }, soon(), note);
    await h.made.stop({ ...watchOf(mail), bookmark: bookmark! }, soon());
    expect(h.service.triggers.size).toBe(1);

    const later = source(), watch = await lost(later);
    later.service.triggers.clear();
    later.service.triggers.set("ti_own", own());
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    await later.made.stop(watch, soon());
    expect(later.service.triggers.size).toBe(1);
  });

  it("is not one with other settings", async () => {
    const h = source(), watch = await lost(h);
    h.service.triggers.clear();
    h.service.triggers.set("ti_own", { ...own(), config: '{"folder":"bills"}' });
    await h.made.stop(watch, soon());
    expect(h.service.triggers.size).toBe(1);
  });

  it("is taken away also when it was made anew for a routine that was on already", async () => {
    const h = source(), { bookmark } = await h.made.begin(watchOf(mail), soon());
    h.service.triggers.clear();
    h.service.triggers.set("x", { id: "x", account: "ca_code", name: "X", config: "{}", disabled_at: null });
    h.service.silent = (path) => path.endsWith("upsert");
    await expect(h.made.catchUp(watchOf(mail), bookmark, soon())).rejects.toMatchObject({ why: "unreachable" });
    h.service.silent = null;
    await h.made.catchUp(watchOf(mail), bookmark, soon());
    expect(h.service.triggers.size).toBe(2);
    await h.made.stop(watchOf(mail), soon());
    expect([...h.service.triggers.keys()]).toEqual(["x"]);
  });

  it("is not taken away from a routine that asks for the same at that moment", async () => {
    const h = source();
    await h.made.begin(watchOf(mail, "r1"), soon());
    const second = h.made.begin(watchOf(mail, "r2"), soon());
    for (let i = 0; i < 40; i++) {
      await Promise.resolve();
      if (h.service.asked.filter(({ path }) => path.endsWith("upsert")).length === 2) break;
    }
    await Promise.all([h.made.stop(watchOf(mail, "r1"), soon()), second]);
    expect(h.service.triggers.size).toBe(1);
    expect(h.made.health(watchOf(mail, "r2"))).toBeNull();
    await h.made.stop(watchOf(mail, "r2"), soon());
    expect(h.service.triggers.size).toBe(0);
  });

  it("is the person's when they made it after Hattera's was deleted over there", async () => {
    const h = source(), { bookmark } = await h.made.begin(watchOf(mail), soon());
    h.service.triggers.clear();
    h.service.triggers.set("ti_own", own());
    await h.made.catchUp(watchOf(mail), bookmark, soon());
    await h.made.stop(watchOf(mail), soon());
    expect([...h.service.triggers.keys()]).toEqual(["ti_own"]);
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
    return { ...h, h, db, store, manager, watcher, prompts, round, files: () => readFileSync(join(dir, "routines.json"), "utf8") + JSON.stringify(db.prepare("SELECT * FROM routine_events").all()) };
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

  it("leaves nothing over there when it went off and on again while nothing could be reached", async () => {
    const h = routine();
    await h.watcher.readOffers();
    const { id } = h.manager.create(input(mail, { schedule: { type: "daily", time: "09:00", weekdays: [1] } }), { by: "person" });
    await h.round();
    h.h.made.close();
    h.service.refuse = () => new Response("", { status: 503 });
    (h.h.made as unknown as { watched: Map<string, unknown> }).watched.clear(); // as after a new start of Hattera
    for (const enabled of [false, true]) { vi.setSystemTime(Date.now() + 1_000); h.manager.update(id, { enabled }, { by: "person" }); }
    await h.round();
    h.service.refuse = null;
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    await h.round();
    expect(h.store.watches()).toMatchObject([{ state: "on" }]);
    h.manager.update(id, { enabled: false }, { by: "person" });
    await h.round();
    expect(h.service.triggers.size).toBe(0);
  });

  it("closes the line of a key that is gone at the next round, also while something else is wrong", async () => {
    const h = routine();
    await h.watcher.readOffers();
    h.manager.create(input(mail), { by: "person" });
    await h.round();
    h.service.refuse = (path) => path === "/connected_accounts" ? new Response("", { status: 503 }) : null;
    h.service.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    await h.round();
    expect([h.store.watches()[0]!.failures, h.service.lines]).toEqual([1, 1]);
    h.h.project = null;
    await h.round();
    expect(h.service.lines).toBe(0);
  });

  it("does not blame the app when Hattera cannot keep what it needs to", async () => {
    const h = routine(), said = vi.spyOn(console, "error").mockImplementation(() => {});
    undo.push(() => said.mockRestore());
    await h.watcher.readOffers();
    h.db.exec("PRAGMA query_only = ON");
    const { id } = h.manager.create(input(mail), { by: "person" });
    await h.round();
    const one = () => h.manager.listRoutines().find((routine) => routine.id === id)!;
    expect(one()).toMatchObject({ enabled: true, notWatching: { why: "no-store" } });
    expect(h.service.triggers.size).toBe(0);
    h.db.exec("PRAGMA query_only = OFF");
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    await h.round();
    expect(one().notWatching).toBeUndefined();
    expect(h.service.triggers.size).toBe(1);
  });

  it("takes away what it asked for when the answer got lost and the routine went off again", async () => {
    const h = routine();
    await h.watcher.readOffers();
    h.service.silent = (path) => path.endsWith("upsert");
    const { id } = h.manager.create(input(mail), { by: "person" });
    await h.round();
    expect(h.manager.listRoutines().find((one) => one.id === id)!.enabled).toBe(false);
    expect(h.service.triggers.size).toBe(1);
    h.service.silent = null;
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    await h.round();
    expect(h.service.triggers.size).toBe(0);
    expect(h.store.watches()).toEqual([]);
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
