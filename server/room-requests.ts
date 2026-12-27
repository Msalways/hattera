// Rooms a Chief makes or changes, when the change is checked before it is
// used (checked-changes.ts) or taken up later by the person. In the person's
// own turn create_room and manage_room write at once, as they always did.
//
// The rules of who may be in which room stay where they are: the server
// passes `refusal`, which is asked again at every write.
import { quotedWords, takenUp, visibleText, type AsideReason } from "../shared/change-aside.ts";
import type { RoomFields, RoomRequestCardData } from "../shared/room-request.ts";
import type { OptionCardData } from "../shared/wire.ts";
import { newId } from "./contracts.ts";
import type { AsideProposal } from "./checked-changes.ts";
import { UNDO_STALE } from "./direct-apply.ts";
import { redactSecretsInText } from "./redact.ts";

export class RoomRequestError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) { super(message); this.name = "RoomRequestError"; this.status = status; }
}

interface Room { id: string; name: string; bulletin?: string; memberIds: string[] }

export interface RoomRequestDeps {
  store: {
    messagesFor(threadId: string): Array<{ id: string; card?: OptionCardData }>;
    appendMessage(threadId: string, message: { role: "bot"; kind: "options"; card: OptionCardData; from?: { botId: string; name: string; color: string } }): { id: string };
    patchMessage(threadId: string, messageId: string, patch: { card: OptionCardData }): unknown;
    group(id: string): Room | null | undefined;
    bot(id: string): { name: string } | null | undefined;
  };
  /** Why only the person makes this change, or null. */
  personOnly(request: RoomRequestCardData): AsideReason | null;
  /** Why this Chief may not make this change now, or null. */
  refusal(request: RoomRequestCardData): string | null;
  create(chiefId: string, fields: Required<RoomFields>): Room;
  update(roomId: string, fields: RoomFields): unknown;
  /** Whether anyone has written in the room. */
  used(roomId: string): boolean;
  /** Removes a room nobody has written in. */
  remove(roomId: string): void;
  canPersist(botId: string, threadId: string, opensCard: boolean): { ok: true } | { ok: false; status: number; error: string };
}

const FIELDS = ["name", "bulletin", "memberIds"] as const;
const fieldOf = (room: Room, field: (typeof FIELDS)[number]) => field === "bulletin" ? room.bulletin ?? "" : room[field];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class RoomRequestService {
  private readonly deps: RoomRequestDeps;
  constructor(deps: RoomRequestDeps) { this.deps = deps; }

  private find(threadId: string, requestId: string) {
    const message = this.deps.store.messagesFor(threadId).find((item) => item.card?.requestId === requestId && item.card.roomChange);
    return message?.card?.roomChange ? { messageId: message.id, card: message.card, request: message.card.roomChange } : null;
  }

  private names(ids: readonly string[]): string {
    return ids.map((id) => `@${this.deps.store.bot(id)?.name ?? id}`).join(", ");
  }

  /** Saves the change without using it. */
  layAside(args: { botId: string; threadId: string; roomId?: string; changes: RoomFields; from?: { botId: string; name: string; color: string } }): AsideProposal {
    const room = args.roomId === undefined ? undefined : this.deps.store.group(args.roomId);
    if (args.roomId !== undefined && !room) throw new RoomRequestError("no such room", 404);
    const changes: RoomFields = {}, before: RoomFields = {};
    let exactBefore = true;
    for (const field of FIELDS) {
      const value = args.changes[field];
      if (value === undefined || (room && same(value, fieldOf(room, field)))) continue;
      Object.assign(changes, { [field]: value });
      if (!room) continue;
      const old = fieldOf(room, field);
      const kept = typeof old === "string" ? redactSecretsInText(old) : [...old!];
      if (!same(kept, old)) exactBefore = false;
      Object.assign(before, { [field]: kept });
    }
    if (!Object.keys(changes).length) throw new RoomRequestError("Nothing would change", 400);
    const request: RoomRequestCardData = {
      version: 1, requestId: newId(), botId: args.botId, threadId: args.threadId, createdAt: Date.now(),
      action: room ? "update" : "create", roomName: room?.name ?? changes.name ?? "", ...(room ? { roomId: room.id, before } : {}), changes, exactBefore,
    };
    const refused = this.deps.refusal(request);
    if (refused) throw new RoomRequestError(refused);
    const allowed = this.deps.canPersist(args.botId, args.threadId, false);
    if (!allowed.ok) throw new RoomRequestError(allowed.error, allowed.status);
    const line = (label: string, was: string | undefined, now: string) => `${label}: ${room ? `${was} → ` : ""}${now}`;
    const detail = [
      ...(changes.name === undefined ? [] : [line("Name", quotedWords(before.name ?? ""), quotedWords(changes.name))]),
      ...(changes.memberIds === undefined ? [] : [visibleText(line("Members", this.names(before.memberIds ?? []), this.names(changes.memberIds)))]),
      ...(changes.bulletin === undefined ? [] : [line("Brief", quotedWords(before.bulletin ?? ""), quotedWords(changes.bulletin))]),
    ].join("\n");
    const title = room ? `Change the room ${quotedWords(room.name)}?` : `Make the room ${quotedWords(changes.name ?? "")}?`;
    const message = this.deps.store.appendMessage(args.threadId, {
      role: "bot", kind: "options", ...(args.from ? { from: args.from } : {}),
      card: { title, subtitle: detail, options: ["Confirm", "Cancel"], requestId: request.requestId, tool: room ? "manage_room" : "create_room",
        dismissed: true, aside: { reason: "unfinished" }, roomChange: request },
    });
    const shown = (fields: RoomFields) => JSON.stringify({ ...fields, ...(fields.memberIds ? { memberIds: this.names(fields.memberIds) } : {}) }, null, 1);
    return {
      requestId: request.requestId, messageId: message.id, title, summary: title, detail, personOnly: () => this.deps.personOnly(request),
      change: { what: room ? `the room "${room.name}"` : "a new room", before: room ? shown(before) : null, after: shown(changes) },
      use: () => ({ result: this.write(args.threadId, request.requestId, "check") }),
    };
  }

  /** The person's answer to a change that lies aside. */
  resolve(args: { botId: string; threadId: string; requestId: string; behavior: string }): { state: "applied" | "denied" | "already_settled"; behavior: string; roomId?: string } | null {
    const found = this.find(args.threadId, args.requestId);
    if (!found) return null;
    if (found.request.botId !== args.botId || found.request.threadId !== args.threadId) throw new RoomRequestError("This room change belongs to another conversation", 403);
    if (args.behavior !== "allow" && args.behavior !== "deny") throw new RoomRequestError("Room changes must be confirmed or cancelled", 400);
    if (found.card.answered) return { state: "already_settled", behavior: found.card.answered };
    if (args.behavior === "deny") {
      this.deps.store.patchMessage(args.threadId, found.messageId, { card: { ...found.card, ...takenUp(found.card), answered: "deny" } });
      return { state: "denied", behavior: "deny" };
    }
    return { state: "applied", behavior: "allow", roomId: this.write(args.threadId, args.requestId, "person").roomId };
  }

  private write(threadId: string, requestId: string, by: "check" | "person"): { roomId: string } {
    const found = this.find(threadId, requestId);
    if (!found || found.card.answered) throw new RoomRequestError("This room change is no longer open");
    const { card, request, messageId } = found;
    const refused = this.deps.refusal(request);
    if (refused) throw new RoomRequestError(refused);
    let roomId = request.roomId;
    if (request.action === "create") {
      roomId = this.deps.create(request.botId, { name: request.changes.name ?? "", bulletin: request.changes.bulletin ?? "", memberIds: request.changes.memberIds ?? [] }).id;
    } else {
      const room = this.deps.store.group(request.roomId!);
      if (!room) throw new RoomRequestError("That room no longer exists", 404);
      if (!this.holds(room, request.before!)) throw new RoomRequestError("This room changed after this was asked for. Ask for it again.");
      this.deps.update(room.id, request.changes);
    }
    this.deps.store.patchMessage(threadId, messageId, { card: { ...card, ...takenUp(card), answered: "allow", held: undefined,
      ...(by === "check" ? { autoApplied: true, dismissed: true } : {}), roomChange: { ...request, roomId: roomId! } } });
    return { roomId: roomId! };
  }

  /** Whether the room still reads as these fields say. */
  private holds(room: Room, fields: RoomFields): boolean {
    return FIELDS.every((field) => {
      if (fields[field] === undefined) return true;
      const now = fieldOf(room, field);
      return same(typeof now === "string" ? redactSecretsInText(now) : now, fields[field]);
    });
  }

  /** Puts a room back as it was before a change the check let through: its
   * fields, or, for a new room, no room, while nobody has written in it. */
  undo(args: { botId: string; threadId: string; requestId: string }):
    | { claimed: false }
    /** `partly`: what was changed since stays as it is. */
    | { claimed: true; state: "already_undone" | "undone"; partly?: true }
    | { claimed: true; state: "invalid"; error: string; status: number; stale?: true } {
    const found = this.find(args.threadId, args.requestId);
    if (!found) return { claimed: false };
    const { card, request, messageId } = found;
    if (card.undone) return { claimed: true, state: "already_undone" };
    const cannot = (error: string, status = 409) => ({ claimed: true as const, state: "invalid" as const, error, status });
    if (!card.autoApplied || card.answered !== "allow" || !request.roomId) return cannot("Only a change that applied on its own can be undone here.");
    if (request.botId !== args.botId || request.threadId !== args.threadId) return cannot("This room change belongs to another conversation", 403);
    if (!request.exactBefore) return cannot("This change can't be undone here.");
    const room = this.deps.store.group(request.roomId);
    const changed = FIELDS.filter((field) => request.changes[field] !== undefined);
    // Only what still reads as this change left it goes back.
    const mine = room ? changed.filter((field) => this.holds(room, { [field]: request.changes[field] })) : [];
    const partly = mine.length < changed.length;
    if (!room || !mine.length || (partly && request.action === "create")) return { ...cannot(UNDO_STALE), stale: true };
    if (request.action === "create") {
      if (this.deps.used(room.id)) return cannot("Someone has written in this room, so it stays. You can delete it from the room itself.");
      this.deps.remove(room.id);
    } else this.deps.update(room.id, Object.fromEntries(mine.map((field) => [field, request.before![field]])));
    this.deps.store.patchMessage(args.threadId, messageId, { card: { ...card, undone: true, ...(partly ? { undonePartly: true } : {}) } });
    return { claimed: true, state: "undone", ...(partly ? { partly } : {}) };
  }
}
