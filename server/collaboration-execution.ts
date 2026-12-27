import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { executionCommand, executionJob, executionTarget, terminalExecution, type ExecutionCommand, type ExecutionJob, type ExecutionReply, type ExecutionStatus, type ExecutionTarget } from "../shared/collaboration-execution.ts";
import type { CollaborationMember } from "../shared/collaboration.ts";
import type { ProviderSnapshot } from "./contracts.ts";
import { ExecutionRefusal, type CollaborationService, SharingPausedError } from "./collaboration-service.ts";
import { writeFileAtomic } from "./atomic.ts";
import { PrivateNetworkBusyError } from "./private-network.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { splitTranscriptAttachments } from "../src/lib/composer-attachments.ts";
import { splitTranscriptCitations } from "../src/lib/citations.ts";

const uuid = z.string().uuid();
const grantSchema = z.object({ id: uuid, groupId: uuid, botId: z.string().min(1).max(100), label: z.string().trim().min(1).max(160),
  members: z.array(z.string().min(1).max(100)).min(1).max(200), enabled: z.boolean(), approval: z.boolean() }).strict();
type Grant = z.infer<typeof grantSchema>;
const ownedSchema = executionJob.extend({ botId: z.string(), fingerprint: z.string(), threadId: z.string().optional(), roomThreadId: z.string().optional(), published: z.boolean().optional() });
type Owned = z.infer<typeof ownedSchema>;
const stateSchema = z.object({ version: z.literal(1), grants: z.array(grantSchema).max(128), incoming: z.array(ownedSchema).max(2000), outgoing: z.array(executionJob).max(2000) }).strict();
const unseenSchema = z.array(z.object({ groupId: uuid, requesterKey: z.string().max(100), id: uuid, until: z.number() }).strict());
export type BotExecutionDescription = Omit<ExecutionTarget, "id" | "label" | "approval"> & { fingerprint: string; unconfirmed?: boolean };
/** Whether a shared bot's account can take work. `unconfirmed`: nobody knows
 * right now, which is no reason to refuse; its turn finds out
 * (ProviderSnapshot.unconfirmed). `usable`: the bot itself is set up. */
export function executionReadiness(snapshot: Pick<ProviderSnapshot, "state" | "authenticated" | "unconfirmed">, usable: boolean): Pick<BotExecutionDescription, "ready" | "reason" | "unconfirmed"> {
  const answers = snapshot.state === "available" && snapshot.authenticated !== false;
  if (answers) return { ready: usable };
  return { ready: false, ...(usable && snapshot.unconfirmed ? { unconfirmed: true } : {}),
    reason: snapshot.unconfirmed === "no-answer" ? "The account on the owner's computer is being checked." : "The owner must finish provider setup or sign-in on their computer." };
}
export interface ExecutionRuntime {
  describe(botId: string, cached?: boolean): Promise<BotExecutionDescription>;
  fingerprint(botId: string): string;
  prepare(job: ExecutionJob, botId: string): { threadId: string; roomThreadId: string };
  start(job: Owned): Promise<void>;
  inspect(job: Owned): { busy: boolean; waiting: boolean; succeeded: boolean; result: string; usage?: ExecutionJob["usage"] };
  stop(job: Owned): Promise<void>;
  publish(job: Owned): void;
  capacity(botId: string): boolean;
}
const portable = (text: string) => redactSecretsInText(splitTranscriptAttachments(splitTranscriptCitations(text).display, false).display)
  .replace(/^.*<(?:attached-(?:file|image)|file|image)\b[^\n]*\bpath\s*=.*$/gmi, "[Local attachment omitted]").slice(0, 64_000);
/** The owner may not have this request yet; the sender is still delivering it. */
const undelivered = (state: ExecutionJob["state"]) => state === "sending" || state === "delivery-unknown";
// Counted from when a person last asked, so work nobody waits for any more does not start.
const DELIVER_FOR_MS = 24 * 60 * 60_000;
// A signed request is accepted up to 5 minutes either side of the owner's clock.
const LATE_COPY_MS = 10 * 60_000;
const MAX_UNSEEN_CANCELS = 500;
const UNCONFIRMED = "Delivery is not confirmed yet. Hattera keeps sending this same request; the owner runs it once at most.";
const STOPPED = "After a day Hattera stopped sending this request. Retry or cancel it.";
const LONGEST_WAIT_MS = 60_000;
const CANCELLED_UNSEEN = "This request was cancelled before it arrived.";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Grants and exactly-once admission stay on the executing installation.
 * The peer channel carries bounded job records, never native auth or sessions. */
export class CollaborationExecution {
  private data: z.infer<typeof stateSchema> = { version: 1, grants: [], incoming: [], outgoing: [] };
  private peers = new Map<string, ExecutionStatus["peers"][number]>();
  private checked = new Map<string, number>();
  private working = new Set<string>();
  /** Tries that led nowhere, by sent request or by owned job that waits for
   * its account (`own:`), and when the next is due. */
  private tries = new Map<string, { failures: number; at: number }>();
  /** Sent requests whose cancellation the owner has answered. */
  private cancelHeard = new Set<string>();
  /** The one submit under way per sent request. */
  private submitting = new Map<string, Promise<void>>();
  /** Requests a member cancelled before this owner had them, until no copy can
   * arrive any more. Saved before the cancellation is answered. */
  private unseen: z.infer<typeof unseenSchema> = [];
  /** Owned jobs whose native turn is being stopped. */
  private stopping = new Set<string>();
  private ticking = false;
  private closed = false;
  private timer: ReturnType<typeof setInterval>;
  private error?: string;
  private pollRotation = 0;
  private path: string;
  private unseenPath: string;
  private options: { dataDir: string; service: CollaborationService; runtime: ExecutionRuntime };
  constructor(options: { dataDir: string; service: CollaborationService; runtime: ExecutionRuntime }) {
    this.options = options;
    this.path = join(options.dataDir, "collaboration", "execution.json");
    // A file of its own: an older version refuses a state with a field it does not know.
    this.unseenPath = join(options.dataDir, "collaboration", "execution-cancelled.json");
    try {
      if (existsSync(this.path)) this.data = stateSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
      if (existsSync(this.unseenPath)) this.unseen = unseenSchema.parse(JSON.parse(readFileSync(this.unseenPath, "utf8")));
    } catch { this.error = "Shared execution records need repair. Execution is disabled; no job was replayed."; }
    if (!this.error) {
      let changed = false;
      for (const job of this.data.incoming) if (["starting", "running", "awaiting-tool-approval", "cancel-requested"].includes(job.state)) {
        job.state = "uncertain"; job.error = "Hattera restarted during this request. Review the owner's task before submitting new work."; changed = true;
      }
      for (const job of this.data.outgoing) if (job.state === "sending") {
        job.state = "delivery-unknown"; job.error = UNCONFIRMED; changed = true;
      }
      if (changed) this.save();
    }
    options.service.setExecutionHandler((groupId, member, command) => this.receive(groupId, member, command));
    this.timer = setInterval(() => { void this.reconcile(); }, 1500); this.timer.unref();
  }
  private available() { if (this.error || this.closed) throw new Error(this.error ?? "Shared execution is stopping."); }
  private save(path = this.path, value: unknown = this.data) {
    if (this.error) throw new Error(this.error);
    mkdirSync(join(this.options.dataDir, "collaboration"), { recursive: true, mode: 0o700 });
    try { writeFileAtomic(path, JSON.stringify(value) + "\n", { mode: 0o600 }); }
    catch { this.error = "Shared execution state has an uncertain write. Restart and review before retrying."; throw new Error(this.error); }
  }
  private grantFor(groupId: string, targetId: string, requester: string) {
    this.available();
    this.options.service.localMember(groupId); this.options.service.member(groupId, requester);
    const grant = this.data.grants.find(value => value.id === targetId && value.groupId === groupId && value.enabled && value.members.includes(requester));
    if (!grant) throw new ExecutionRefusal("The owner has not granted this person access to that bot/account.", true);
    return grant;
  }
  private valid(job: Owned) {
    const grant = this.grantFor(job.groupId, job.targetId, job.requesterKey);
    if (grant.botId !== job.botId || this.options.runtime.fingerprint(job.botId) !== job.fingerprint) throw new Error("The shared bot's configuration or permission changed. A new request is needed.");
    return grant;
  }
  assertThread(threadId: string) {
    const job = this.data.incoming.find(value => value.threadId === threadId);
    if (!job) return;
    if (!['starting', 'running', 'awaiting-tool-approval'].includes(job.state)) throw new Error("This shared execution is no longer authorized. Start a new request.");
    this.valid(job);
  }
  private publicJob(job: Owned): ExecutionJob { return executionJob.parse(job); }
  private async target(grant: Grant) {
    const description = await this.options.runtime.describe(grant.botId, true);
    return executionTarget.parse({ ...description, id: grant.id, label: grant.label, approval: grant.approval });
  }
  async grant(input: { groupId: string; botId: string; label: string; members: string[]; approval: boolean }) {
    this.available();
    const owner = this.options.service.localMember(input.groupId);
    for (const key of input.members) { const member = this.options.service.member(input.groupId, key); if (member.publicKey === owner.publicKey) throw new Error("Choose other group members to share with."); }
    await this.options.runtime.describe(input.botId, true);
    if (this.data.grants.length >= 128) throw new Error("This installation has reached its shared execution grant limit.");
    const grant = grantSchema.parse({ ...input, id: randomUUID(), enabled: true });
    this.data.grants.push(grant); this.save(); return grant.id;
  }
  revoke(groupId: string, id: string) {
    this.available(); this.options.service.localMember(groupId);
    const grant = this.data.grants.find(value => value.id === id && value.groupId === groupId);
    if (!grant) throw new Error("This execution permission belongs to another installation.");
    grant.enabled = false; this.save(); void this.reconcile();
  }
  async receive(groupId: string, member: CollaborationMember, command: ExecutionCommand): Promise<ExecutionReply> {
    this.available(); this.options.service.member(groupId, member.publicKey);
    if (command.op === "catalog") {
      const grants = this.data.grants.filter(value => value.groupId === groupId && value.enabled && value.members.includes(member.publicKey));
      const targets = await Promise.all(grants.map(async grant => {
        try { return await this.target(grant); }
        catch { return null; }
      }));
      return { kind: "catalog", targets: targets.filter((value): value is ExecutionTarget => value !== null) };
    }
    let job = this.data.incoming.find(value => value.id === command.id);
    if (job && (job.groupId !== groupId || job.requesterKey !== member.publicKey)) throw new Error("This request belongs to another person or group.");
    if (command.op === "submit") {
      if (job) {
        if (job.targetId !== command.targetId || digest(job.text) !== digest(command.text)) throw new ExecutionRefusal("This request ID already names different work.", true);
        return { kind: "job", job: this.publicJob(job) };
      }
      const allowed = () => {
        if (this.unseen.some(value => value.id === command.id && value.groupId === groupId && value.requesterKey === member.publicKey && value.until > Date.now())) throw new ExecutionRefusal(CANCELLED_UNSEEN, true);
        return this.grantFor(groupId, command.targetId, member.publicKey);
      };
      const grant = allowed();
      const description = await this.options.runtime.describe(grant.botId, true).catch(() => {
        throw new ExecutionRefusal("The shared bot is not available on the owner's computer right now.", false);
      });
      allowed();
      if (this.options.runtime.fingerprint(grant.botId) !== description.fingerprint) throw new ExecutionRefusal("The shared bot changed while the request was checked.", false);
      // Description can await native CLI probes. Another copy may have been
      // durably admitted meanwhile; never enqueue a second native dispatch.
      const admitted = this.data.incoming.find(value => value.id === command.id);
      if (admitted) {
        if (admitted.groupId !== groupId || admitted.requesterKey !== member.publicKey || admitted.targetId !== command.targetId || digest(admitted.text) !== digest(command.text)) throw new ExecutionRefusal("This request ID already names different work.", true);
        return { kind: "job", job: this.publicJob(admitted) };
      }
      if (!description.ready && !description.unconfirmed) throw new ExecutionRefusal(description.reason ?? "This provider account needs setup on the owner's computer.", false);
      if (this.data.incoming.length >= 2000) throw new ExecutionRefusal("The owner's computer keeps 2000 shared requests at most and takes no new ones.", false);
      if (this.data.incoming.filter(value => value.botId === grant.botId && !terminalExecution(value.state)).length >= 32) throw new ExecutionRefusal("The owner's request queue for this bot is full.", false);
      const owner = this.options.service.localMember(groupId), now = Date.now();
      job = { id: command.id, groupId, targetId: grant.id, requester: member.name, requesterKey: member.publicKey,
        owner: owner.name, ownerKey: owner.publicKey, target: executionTarget.parse({ ...description, id: grant.id, label: grant.label, approval: grant.approval }), text: command.text, createdAt: now, updatedAt: now,
        state: grant.approval ? "pending-approval" : "queued", botId: grant.botId, fingerprint: description.fingerprint };
      this.data.incoming.push(job); this.save();
    }
    // The request itself may still be on its way: it must not start after this.
    if (!job && command.op === "cancel") { this.closeUnseen(groupId, member.publicKey, command.id); throw new ExecutionRefusal(CANCELLED_UNSEEN, true); }
    if (!job) throw new Error("This request was not received by the owner.");
    if (command.op === "cancel") await this.cancelOwned(job);
    return { kind: "job", job: this.publicJob(job) };
  }
  private closeUnseen(groupId: string, requesterKey: string, id: string) {
    const now = Date.now(), open = this.unseen.filter(value => value.until > now && !(value.id === id && value.groupId === groupId && value.requesterKey === requesterKey));
    // Per member, so one member's requests never leave another's uncancelled.
    if (open.filter(value => value.groupId === groupId && value.requesterKey === requesterKey).length >= MAX_UNSEEN_CANCELS) throw new Error("Too many requests were cancelled before they arrived. Retry later.");
    this.unseen = [...open, { groupId, requesterKey, id, until: now + LATE_COPY_MS }];
    this.save(this.unseenPath, this.unseen);
  }
  async decide(groupId: string, id: string, allow: boolean) {
    this.available(); this.options.service.localMember(groupId);
    const job = this.data.incoming.find(value => value.id === id && value.groupId === groupId);
    if (!job || job.state !== "pending-approval") throw new Error("This request no longer awaits approval.");
    if (allow) this.valid(job);
    job.state = allow ? "queued" : "denied"; job.updatedAt = Date.now(); this.save();
  }
  /** `reason`: why this computer ends it, when no person did. */
  private async cancelOwned(job: Owned, reason?: string) {
    if (terminalExecution(job.state) || this.stopping.has(job.id)) return;
    this.tries.delete(`own:${job.id}`);
    // Who ended it first gives the reason; a later stop only repeats the stop.
    if (job.state !== "cancel-requested") { if (reason) job.error = reason.slice(0, 300); else delete job.error; }
    if (!job.threadId) { job.state = "cancelled"; job.updatedAt = Date.now(); this.save(); return; }
    job.state = "cancel-requested"; job.updatedAt = Date.now(); this.save();
    this.stopping.add(job.id);
    try { await this.options.runtime.stop(job); if (!terminalExecution(job.state) && !this.options.runtime.inspect(job).busy) { job.state = "cancelled"; this.save(); } }
    catch { if (!terminalExecution(job.state)) { job.state = "uncertain"; job.error = "Cancellation could not be confirmed. Review the owner's task."; this.save(); } }
    finally { this.stopping.delete(job.id); }
  }
  async cancel(groupId: string, id: string, incoming: boolean) {
    this.available(); this.options.service.localMember(groupId);
    if (incoming) {
      const job = this.data.incoming.find(value => value.id === id && value.groupId === groupId);
      if (!job) throw new Error("Unknown local execution request.");
      await this.cancelOwned(job); return;
    }
    const job = this.data.outgoing.find(value => value.id === id && value.groupId === groupId);
    if (!job) throw new Error("Unknown sent execution request.");
    if (terminalExecution(job.state)) return;
    // Written down first: an owner who cannot be reached now is told later.
    this.cancelHeard.delete(id); this.tries.delete(id);
    if (job.state !== "cancel-requested") { job.state = "cancel-requested"; delete job.error; job.updatedAt = Date.now(); this.save(); }
    await this.exchange(job);
  }
  async request(input: { groupId: string; ownerKey: string; targetId: string; text: string; id: string }) {
    this.available(); const requester = this.options.service.localMember(input.groupId), owner = this.options.service.member(input.groupId, input.ownerKey);
    const command = executionCommand.parse({ op: "submit", id: input.id, targetId: input.targetId, text: input.text.trim() });
    if (command.op !== "submit") throw new Error("Expected a task request.");
    let job = this.data.outgoing.find(value => value.id === input.id);
    if (job && (job.groupId !== input.groupId || job.ownerKey !== input.ownerKey || job.targetId !== input.targetId || job.text !== command.text)) throw new Error("This request ID already names different work.");
    if (!job) {
      if (this.data.outgoing.length >= 2000) throw new Error("The sent request archive is full.");
      const target = this.peers.get(`${input.groupId}/${input.ownerKey}`)?.targets.find(value => value.id === input.targetId);
      if (!target) throw new Error("Refresh the shared provider list before choosing this target.");
      job = executionJob.parse({ ...input, target, requester: requester.name, requesterKey: requester.publicKey, owner: owner.name, createdAt: Date.now(), updatedAt: Date.now(), state: "sending" });
      this.data.outgoing.push(job); this.save();
    }
    else if (terminalExecution(job.state)) return job;
    else if (undelivered(job.state)) {
      if (job.error?.endsWith(STOPPED)) job.error = UNCONFIRMED;
      job.updatedAt = Date.now(); this.tries.delete(job.id); this.save();
    }
    await this.exchange(job);
    return job;
  }
  /** Nobody asked for this request again for a day: it is no longer sent. */
  private overdue(job: ExecutionJob) { return undelivered(job.state) && Date.now() - job.updatedAt >= DELIVER_FOR_MS; }
  /** One exchange about a sent request, chosen by its state. Until the owner
   * is known to have it that is the request itself: the same ID is admitted
   * once, so sending it again is safe, and asking about it delivers nothing.
   * One submit at a time, so its answer is never older than another's. */
  private exchange(job: ExecutionJob): Promise<void> {
    const command: ExecutionCommand = undelivered(job.state) && !this.overdue(job) ? { op: "submit", id: job.id, targetId: job.targetId, text: job.text }
      : job.state === "cancel-requested" && !this.cancelHeard.has(job.id) ? { op: "cancel", id: job.id } : { op: "read", id: job.id };
    if (command.op !== "submit") return this.send(job, command);
    const underway = this.submitting.get(job.id) ?? this.send(job, command).finally(() => this.submitting.delete(job.id));
    this.submitting.set(job.id, underway);
    return underway;
  }
  private async send(job: ExecutionJob, command: Exclude<ExecutionCommand, { op: "catalog" }>) {
    const key = `poll:${job.id}`;
    this.working.add(key);
    try {
      const reply = await this.options.service.callExecution(job.groupId, job.ownerKey, command);
      if (this.closed) return;
      if (reply.kind !== "job") throw new Error("Unexpected execution receipt.");
      this.updateOutgoing(job, reply.job);
      this.tries.delete(job.id);
      if (command.op === "cancel") this.cancelHeard.add(job.id);
    } catch (error) {
      if (this.closed || this.error) return;
      if (command.op !== "read" || undelivered(job.state)) this.putOff(job.id);
      this.unanswered(job, command.op, error);
      this.warn(job.id, command.op === "read" ? "Status unavailable" : command.op === "cancel" ? "Cancellation unconfirmed" : "Delivery unconfirmed", error);
    } finally { this.working.delete(key); }
  }
  private putOff(key: string) {
    const failures = (this.tries.get(key)?.failures ?? 0) + 1;
    this.tries.set(key, { failures, at: Date.now() + Math.min(LONGEST_WAIT_MS, 2000 * 2 ** Math.min(failures - 1, 5)) });
  }
  private due(key: string) {
    const wait = (this.tries.get(key)?.at ?? 0) - Date.now();
    return wait <= 0 || wait > LONGEST_WAIT_MS; // The clock was set back.
  }
  private warn(id: string, what: string, error: unknown) {
    const warning = `warning:${id}`;
    if (Date.now() - (this.checked.get(warning) ?? 0) <= 30_000) return;
    this.checked.set(warning, Date.now());
    console.warn(`[shared-execution] ${what} for ${id}: ${redactSecretsInText(error instanceof Error ? error.message : "Peer unavailable").slice(0, 300)}`);
  }
  /** What an exchange without a job in its answer says about the request. An
   * answer that came in meanwhile by another exchange is never overwritten. */
  private unanswered(job: ExecutionJob, op: ExecutionCommand["op"], error: unknown) {
    const set = (state: ExecutionJob["state"], reason?: string) => {
      if (job.state === state && job.error === reason) return;
      job.state = state; if (reason) job.error = reason; else delete job.error;
      if (terminalExecution(state)) job.updatedAt = Date.now();
      this.save();
    };
    // The owner does not have it, and takes no copy that is still on its way.
    if (op !== "read" && job.state === "cancel-requested" && error instanceof ExecutionRefusal && error.final) return set("cancelled");
    if (op !== "submit" || !undelivered(job.state)) return;
    if (error instanceof ExecutionRefusal) return set(error.final ? "denied" : "sending", error.message.slice(0, 300));
    // Refused on this computer before sending: this try changes nothing.
    if (!(error instanceof PrivateNetworkBusyError)) set("delivery-unknown", UNCONFIRMED);
  }
  private updateOutgoing(job: ExecutionJob, reply: ExecutionJob) {
    if (reply.id !== job.id || reply.groupId !== job.groupId || reply.ownerKey !== job.ownerKey || reply.requesterKey !== job.requesterKey || reply.targetId !== job.targetId || reply.text !== job.text) throw new Error("The owner returned another request's record.");
    if (terminalExecution(job.state) && !terminalExecution(reply.state)) return;
    // The owner may have answered before it heard of the cancellation.
    const next = job.state === "cancel-requested" && !terminalExecution(reply.state) ? { ...reply, state: job.state } : reply;
    if (digest(job) === digest(next)) return;
    Object.assign(job, next); if (!next.error) delete job.error; this.save();
  }
  private async refresh(groupId: string) {
    const key = `refresh:${groupId}`;
    if (this.working.has(key) || this.closed || this.error || Date.now() - (this.checked.get(groupId) ?? 0) < 8000) return;
    this.working.add(key); this.checked.set(groupId, Date.now());
    try {
      const local = this.options.service.localMember(groupId);
      for (const member of this.options.service.ledger(groupId).members().filter(value => value.active && value.publicKey !== local.publicKey)) {
        const peerKey = `${groupId}/${member.publicKey}`, previous = this.peers.get(peerKey);
        this.peers.set(peerKey, { publicKey: member.publicKey, name: member.name, targets: previous?.targets ?? [], lastContactAt: previous?.lastContactAt, state: "checking" });
        try {
          const reply = await this.options.service.callExecution(groupId, member.publicKey, { op: "catalog" });
          if (reply.kind !== "catalog") throw new Error("Unexpected provider catalog.");
          this.peers.set(peerKey, { publicKey: member.publicKey, name: member.name, targets: reply.targets, state: "reachable", lastContactAt: Date.now() });
        } catch { this.peers.set(peerKey, { publicKey: member.publicKey, name: member.name, targets: previous?.targets ?? [], lastContactAt: previous?.lastContactAt, state: "unreachable" }); }
      }
    } catch { /* Paused/revoked groups are hidden by status. */ }
    finally { this.working.delete(key); }
  }
  async status(groupId: string): Promise<ExecutionStatus> {
    const local = this.options.service.localMember(groupId);
    if (this.error) return { peers: [], grants: [], incoming: [], outgoing: [], error: this.error };
    void this.refresh(groupId);
    // Everyone in the group from the first answer on. refresh() asks them one
    // after the other, and a member listed only once asked appeared seconds
    // later, above the sharing form, moving its button away under a press.
    // By key: someone who joined twice, after a lost reply, holds two grants.
    const peers = new Map<string, ExecutionStatus["peers"][number]>();
    for (const member of this.options.service.ledger(groupId).members()) {
      if (!member.active || member.publicKey === local.publicKey) continue;
      peers.set(member.publicKey, this.peers.get(`${groupId}/${member.publicKey}`) ?? { publicKey: member.publicKey, name: member.name, targets: [], state: "checking" });
    }
    const grants = await Promise.all(this.data.grants.filter(value => value.groupId === groupId).map(async grant => {
      const target = await this.target(grant).catch(() => ({ id: grant.id, label: grant.label, botName: "Removed bot", account: "Unavailable", driver: "unknown", model: "Unavailable", approval: grant.approval, ready: false, reason: "The shared bot is no longer available." }));
      return { ...target, botId: grant.botId, members: grant.members, enabled: grant.enabled };
    }));
    return { peers: [...peers.values()], grants,
      incoming: this.data.incoming.filter(value => value.groupId === groupId).slice(-50).map(value => ({ ...this.publicJob(value), botId: value.botId, threadId: value.threadId })),
      outgoing: this.data.outgoing.filter(value => value.groupId === groupId).slice(-50) };
  }
  async reconcile() {
    if (this.closed || this.error) return;
    // Sending does not wait for this computer's own work, nor fail with it.
    try { this.deliver(); } catch { /* The sticky write error disables further dispatch. */ }
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const job of this.data.incoming) {
        if (this.closed || this.error) return;
        try { await this.advance(job); }
        catch (error) { this.warn(job.id, "Queued work could not continue", error); /* Revalidated next tick. */ }
      }
    } finally { this.ticking = false; }
  }
  private deliver() {
    const due = this.data.outgoing.filter(job => !terminalExecution(job.state) && !this.working.has(`poll:${job.id}`) && this.due(job.id));
    if (!due.length) return;
    const job = due[this.pollRotation++ % due.length]!;
    // From here on it only asks, which starts nothing, in case the owner has it.
    if (this.overdue(job) && !job.error?.endsWith(STOPPED)) {
      const reason = job.state === "sending" && job.error ? job.error : "Delivery was not confirmed.";
      job.state = "delivery-unknown"; job.error = `${reason.slice(0, 299 - STOPPED.length)} ${STOPPED}`; this.save();
    }
    void this.exchange(job).catch(() => { /* The sticky write error disables further dispatch. */ });
  }
  private expired(job: Owned) { return job.state === "queued" && Date.now() - job.updatedAt >= DELIVER_FOR_MS; }
  private expire(job: Owned, why: string) {
    job.state = "failed"; job.error = `This request could not start within a day: ${why}.`; job.updatedAt = Date.now();
    this.tries.delete(`own:${job.id}`);
  }
  private async advance(job: Owned) {
    if (terminalExecution(job.state)) {
      if (!job.published && job.roomThreadId) { this.options.runtime.publish(job); job.published = true; this.save(); }
      return;
    }
    // One that is being stopped is only watched: it is ending already.
    if (job.state !== "cancel-requested") try { this.valid(job); }
    catch (error) {
      if (!(error instanceof SharingPausedError)) await this.cancelOwned(job, error instanceof Error ? error.message : undefined);
      else if (job.threadId) await this.cancelOwned(job, "Sharing was paused on the owner's computer while this ran, so it was stopped. A new request is needed.");
      else if (this.expired(job)) { this.expire(job, "sharing was paused on the owner's computer"); this.save(); }
      return;
    }
    if (job.state === "queued") {
      if (!this.due(`own:${job.id}`) || !this.options.runtime.capacity(job.botId)) return;
      const description = await this.options.runtime.describe(job.botId);
      if (this.closed || job.state !== "queued" || !this.options.runtime.capacity(job.botId)) return;
      this.valid(job);
      // One check of the account answers for everything queued for this bot.
      const needsSetup = !description.ready && !description.unconfirmed;
      for (const queued of this.data.incoming) if (queued.botId === job.botId && queued.state === "queued") {
        if (!needsSetup) { this.tries.delete(`own:${queued.id}`); delete queued.error; }
        // Nothing has run, so it waits for the owner, for a day like a request on its way.
        else if (this.expired(queued)) this.expire(queued, "the owner's provider account was not ready");
        else { this.putOff(`own:${queued.id}`); queued.error = description.reason; }
      }
      if (needsSetup) { this.save(); return; }
      const prepared = this.options.runtime.prepare(this.publicJob(job), job.botId);
      Object.assign(job, prepared, { state: "starting", updatedAt: Date.now() }); this.save();
      void this.options.runtime.start(job).then(() => {
        if (job.state === "starting") job.state = "running";
        job.updatedAt = Date.now(); this.save();
      }).catch(() => { if (!this.error && !terminalExecution(job.state)) { job.state = "failed"; job.error = "The owner's provider could not complete this request. Review its local task."; job.updatedAt = Date.now(); this.save(); } }).catch(() => { /* The sticky write error disables further dispatch. */ });
    } else if (job.threadId && job.state !== "starting") {
      const result = this.options.runtime.inspect(job);
      if (!result.busy) {
        job.state = job.state === "cancel-requested" ? "cancelled" : result.succeeded ? "succeeded" : "failed";
        job.result = portable(result.result); job.usage = result.usage; job.updatedAt = Date.now(); this.save();
      } else if (job.state !== "cancel-requested") {
        const next = result.waiting ? "awaiting-tool-approval" : "running";
        if (job.state !== next) { job.state = next; job.updatedAt = Date.now(); this.save(); }
      }
    }
  }
  close() { this.closed = true; clearInterval(this.timer); }
}
