// The line over which Composio tells what happens in a person's apps.
//
// It carries the events of a whole Composio project, whoever they belong to.
// So it is only ever opened with the person's own project key, and what comes
// in is handed on unread: composio-starts.ts drops what is not theirs before
// anything is kept or logged. Nothing here writes down what a message says.
//
// The messages are those of the Pusher protocol, version 7, of which this uses
// five. Composio's own client describes this line as meant for prototypes, and
// a message that was sent while it was down is not sent again.
import { WebSocket } from "ws";
import { z } from "zod";

import { holdCallback } from "../../shared/request-listener.mjs";
import type { WatchTrouble } from "../../shared/routine-starts.ts";
import { troubleOf } from "./trouble.ts";
import { WatchProblem } from "./source.ts";

export interface LineSocket {
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
  send(text: string): void;
  terminate(): void;
}
export const openSocket = (url: string): LineSocket => new WebSocket(url, { maxPayload: 1_000_000, handshakeTimeout: 20_000 });

export interface LineOptions {
  /** Which project's line, and the leave to listen to it. */
  credentials(signal: AbortSignal): Promise<unknown>;
  authorize(channel: string, socketId: string, signal: AbortSignal): Promise<unknown>;
  /** One whole message, as it came. */
  heard(message: unknown): void;
  /** It is up again after it was down: something may have been missed. */
  back(): void;
  open?: (url: string) => LineSocket;
}

const credentialsShape = z.object({
  pusher_key: z.string().regex(/^[A-Za-z0-9]{1,100}$/),
  pusher_cluster: z.string().regex(/^[a-z0-9-]{1,40}$/),
  project_id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
});
const authShape = z.object({ auth: z.string().min(1), channel_data: z.string().optional() });
const frameShape = z.object({ event: z.string(), channel: z.string().optional(), data: z.unknown() });
const partShape = z.object({ id: z.string().min(1).max(200), index: z.number().int().min(0).max(1_000), chunk: z.string(), final: z.boolean() });
const EVENT = "trigger_to_client";
const FIRST_WAIT_MS = 1_000, LONGEST_WAIT_MS = 60_000, SETUP_MS = 30_000, QUIET_MS = 120_000, ANSWER_MS = 30_000;
/** Up for this long, it counts as a good line. One that breaks again sooner
 * goes on waiting longer each time. */
const STEADY_MS = 5 * 60_000;
/** Where the service says that the same try would fail again. */
const HOPELESS_WAIT_MS = 30 * 60_000;
/** Of messages that come in parts, only so much waits for the rest. */
const PARTS = { messages: 100, characters: 10_000_000, ms: 60_000 };

const parsed = (text: unknown): unknown => {
  if (typeof text !== "string") return text;
  try { return JSON.parse(text); } catch { return undefined; }
};

export class ComposioLine {
  private readonly options: LineOptions;
  private socket: LineSocket | null = null;
  private state: "closed" | "opening" | "up" | "waiting" = "closed";
  private lost = false;
  private failures = 0;
  private trouble: WatchTrouble | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** When a line that waits is opened again. */
  private againAt = 0;
  /** Until when the service asked not to be asked. It holds also when nobody
   * needs the line meanwhile. */
  private notBefore = 0;
  private upSince = 0;
  private heardAt = 0;
  private sweep: NodeJS.Timeout | null = null;
  private waiting: { done(): void; failed(error: WatchProblem): void }[] = [];
  private parts = new Map<string, { chunks: Map<number, string>; last?: number; size: number; since: number }>();
  /** Goes up with every attempt, so that an old one can change nothing. */
  private attempt = 0;

  constructor(options: LineOptions) { this.options = options; }

  /** What is wrong with it, or null while it is up. */
  health(): WatchTrouble | null { return this.state === "up" ? null : this.trouble ?? "unreachable"; }

  /** No timer runs while the computer sleeps, and after that a line can look
   * well that ended long ago. */
  private overslept(): boolean {
    const silent = Date.now() - this.heardAt;
    return this.state === "up" && (silent < 0 || silent > this.quietMs + ANSWER_MS);
  }

  /** Opens it if need be, and waits until it is up or this try has failed. */
  ready(): Promise<void> {
    if (this.overslept()) {
      this.lost = true;
      void this.connect();
    }
    if (this.state === "up") return Promise.resolve();
    // It is opened again by itself, and not sooner because many ask.
    const left = (this.state === "waiting" ? this.againAt : this.notBefore) - Date.now();
    if (this.state !== "opening" && left > 0) return Promise.reject(new WatchProblem(this.trouble ?? "unreachable", left));
    const answer = new Promise<void>((done, failed) => this.waiting.push({ done, failed }));
    if (this.state !== "opening") void this.connect();
    return answer;
  }

  /** Nobody needs it now. */
  close(): void {
    this.lost = false;
    this.failures = 0;
    if (this.notBefore <= Date.now()) this.trouble = null;
    this.drop();
    this.settle(new WatchProblem("unreachable"));
  }

  /** It is about another project from now on. */
  forget(): void {
    this.notBefore = 0;
    this.close();
  }

  private drop(): void {
    this.attempt++;
    this.state = "closed";
    this.parts.clear();
    if (this.sweep) clearTimeout(this.sweep);
    this.sweep = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const { socket } = this;
    this.socket = null;
    try { socket?.terminate(); } catch { /* it is gone already */ }
  }
  private settle(problem?: WatchProblem): void {
    for (const { done, failed } of this.waiting.splice(0)) {
      if (problem) failed(problem);
      else done();
    }
  }
  private later(ms: number, work: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(work, ms);
    this.timer.unref?.();
  }

  private async connect(): Promise<void> {
    this.drop();
    const mine = this.attempt;
    this.state = "opening";
    this.later(SETUP_MS, () => this.fail(mine, new WatchProblem("unreachable")));
    try {
      const told = credentialsShape.safeParse(await this.options.credentials(AbortSignal.timeout(SETUP_MS)));
      if (mine !== this.attempt) return;
      if (!told.success) throw new WatchProblem("changed");
      const { pusher_key: key, pusher_cluster: cluster, project_id: project } = told.data;
      const channel = `private-${project}_triggers`;
      const socket = (this.options.open ?? openSocket)(`wss://ws-${cluster}.pusher.com/app/${key}?protocol=7&client=hattera&version=1`);
      this.socket = socket;
      socket.on("error", () => this.fail(mine, new WatchProblem("unreachable")));
      socket.on("close", () => this.fail(mine, new WatchProblem("unreachable")));
      socket.on("message", holdCallback((data) => this.message(mine, socket, channel, String(data)), (error) => this.fail(mine, troubleOf(error))));
    } catch (error) { this.fail(mine, troubleOf(error)); }
  }

  private fail(mine: number, problem: WatchProblem): void {
    if (mine !== this.attempt) return;
    if (this.state === "up") {
      this.lost = true;
      if (Date.now() - this.upSince >= STEADY_MS) this.failures = 0;
    }
    this.drop();
    this.state = "waiting";
    this.trouble = problem.why;
    this.failures++;
    const wait = Math.max(problem.retryAfterMs ?? 0, Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(this.failures - 1, 10)));
    this.againAt = Date.now() + wait;
    this.notBefore = problem.retryAfterMs ? this.againAt : 0;
    this.later(wait, () => void this.connect());
    this.settle(problem);
  }

  /** Quiet for long: ask whether it is still there, and give up on it if not. */
  private listen(mine: number, socket: LineSocket, quietMs: number): void {
    this.later(quietMs, () => {
      if (mine !== this.attempt) return;
      try { socket.send(JSON.stringify({ event: "pusher:ping", data: {} })); } catch { /* the wait below ends it */ }
      this.later(ANSWER_MS, () => this.fail(mine, new WatchProblem("unreachable")));
    });
  }
  private quietMs = QUIET_MS;

  private async message(mine: number, socket: LineSocket, channel: string, text: string): Promise<void> {
    if (mine !== this.attempt) return;
    const frame = frameShape.safeParse(parsed(text));
    if (!frame.success) return;
    this.heardAt = Date.now();
    if (this.state === "up") this.listen(mine, socket, this.quietMs);
    const { event } = frame.data, data = parsed(frame.data.data);
    switch (event) {
      case "pusher:ping": socket.send(JSON.stringify({ event: "pusher:pong", data: {} })); return;
      case "pusher:connection_established": {
        const told = z.object({ socket_id: z.string().regex(/^[\d.]{1,100}$/), activity_timeout: z.number().positive().optional() }).safeParse(data);
        if (!told.success) throw new WatchProblem("changed");
        this.quietMs = Math.min(QUIET_MS, (told.data.activity_timeout ?? QUIET_MS / 1_000) * 1_000);
        const leave = authShape.safeParse(await this.options.authorize(channel, told.data.socket_id, AbortSignal.timeout(SETUP_MS)));
        if (mine !== this.attempt) return;
        if (!leave.success) throw new WatchProblem("changed");
        socket.send(JSON.stringify({ event: "pusher:subscribe", data: { channel, ...leave.data } }));
        return;
      }
      case "pusher_internal:subscription_succeeded": {
        if (frame.data.channel !== channel || this.state === "up") return;
        this.state = "up";
        this.trouble = null;
        this.upSince = Date.now();
        this.listen(mine, socket, this.quietMs);
        this.settle();
        if (this.lost) this.options.back();
        this.lost = false;
        return;
      }
      case "pusher:subscription_error": throw new WatchProblem("refused");
      case "pusher:error": {
        const code = z.object({ code: z.number() }).safeParse(data).data?.code ?? 0;
        // Too many lines at once in that project, or too much on them.
        if (code === 4_004 || code === 4_100) throw new WatchProblem("busy", LONGEST_WAIT_MS);
        // 4000 to 4099 means that the same try would fail again.
        throw code >= 4_000 && code < 4_100 ? new WatchProblem("changed", HOPELESS_WAIT_MS) : new WatchProblem("unreachable");
      }
      case EVENT:
        if (frame.data.channel === channel) this.options.heard(data);
        return;
      case `chunked-${EVENT}`:
        if (frame.data.channel === channel) this.part(data);
        return;
    }
  }

  private part(data: unknown): void {
    const read = partShape.safeParse(data);
    if (!read.success) return;
    const { id, index, chunk, final } = read.data;
    const message = this.parts.get(id) ?? { chunks: new Map<number, string>(), size: 0, since: Date.now() };
    message.size += chunk.length - (message.chunks.get(index)?.length ?? 0);
    message.chunks.set(index, chunk);
    if (final) message.last = index;
    this.parts.set(id, message);
    if (message.last !== undefined && message.chunks.size === message.last + 1) {
      this.parts.delete(id);
      this.options.heard(parsed(Array.from({ length: message.last + 1 }, (_, at) => message.chunks.get(at) ?? "").join("")));
      return;
    }
    let missed = false, size = [...this.parts.values()].reduce((sum, one) => sum + one.size, 0);
    for (const [name, one] of this.parts) {
      if (this.parts.size <= PARTS.messages && size <= PARTS.characters) break;
      this.parts.delete(name);
      size -= one.size;
      missed = true;
    }
    // Whose it was is not known, so everything watched is caught up on.
    if (missed) this.options.back();
    this.sweepLater();
  }
  /** The rest of a message that never comes is noticed without another one. */
  private sweepLater(): void {
    if (this.sweep || !this.parts.size) return;
    this.sweep = setTimeout(() => {
      this.sweep = null;
      const before = this.parts.size, now = Date.now();
      for (const [name, one] of this.parts) if (now - one.since >= PARTS.ms) this.parts.delete(name);
      if (this.parts.size < before) this.options.back();
      this.sweepLater();
    }, PARTS.ms);
    this.sweep.unref?.();
  }
}
