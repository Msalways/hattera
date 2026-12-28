// Rooms a Chief makes or changes where the change is checked first.
import { describe, expect, it, vi } from "vitest";

import type { AsideReason } from "../shared/change-aside.ts";
import type { RoomFields } from "../shared/room-request.ts";
import type { OptionCardData } from "../shared/wire.ts";
import { RoomRequestService } from "./room-requests.ts";

function harness() {
  const rooms = new Map([["r1", { id: "r1", name: "Release", bulletin: "Ship it.", memberIds: ["chief", "ada"] }]]);
  const messages: Array<{ id: string; card?: OptionCardData }> = [];
  const refusal = vi.fn((): string | null => null);
  const personOnly = vi.fn((): AsideReason | null => null);
  const used = vi.fn(() => false);
  const service = new RoomRequestService({
    store: {
      messagesFor: () => messages,
      appendMessage: (_thread, { card }) => { const message = { id: `m${messages.length}`, card }; messages.push(message); return message; },
      patchMessage: (_thread, id, { card }) => Object.assign(messages.find((message) => message.id === id)!, { card }),
      group: (id) => rooms.get(id), bot: (id) => ({ name: id }),
    },
    refusal, used, personOnly,
    create: (_chief, fields) => { const room = { id: `r${rooms.size + 1}`, ...fields }; rooms.set(room.id, room); return room; },
    update: (id, fields) => Object.assign(rooms.get(id)!, fields),
    remove: (id) => { rooms.delete(id); },
    canPersist: (_botId, _threadId, opensCard) => opensCard ? { ok: false, status: 429, error: "too many cards" } : { ok: true },
  });
  const place = { botId: "chief", threadId: "t" };
  const lay = (changes: RoomFields, roomId?: string) => service.layAside({ ...place, changes, ...(roomId ? { roomId } : {}) });
  return { service, rooms, messages, refusal, personOnly, used, lay, place, card: () => messages.at(-1)!.card! };
}

describe("a room change that is checked first", () => {
  it("writes nothing until it is used, and Undo puts the old fields back", async () => {
    const h = harness();
    const proposal = h.lay({ bulletin: "Ship it\u200b on Friday." }, "r1");
    expect(h.rooms.get("r1")!.bulletin).toBe("Ship it.");
    expect(h.card()).toMatchObject({ dismissed: true, aside: { reason: "unfinished" } });
    // The bot's words stand in quotation marks, with what is hidden shown.
    expect(proposal.detail).toBe("Brief: “Ship it.” → “Ship it[U+200B] on Friday.”");
    expect(proposal.change).toMatchObject({ before: expect.stringContaining("Ship it."), after: expect.stringContaining("Friday") });

    await proposal.use();
    expect(h.rooms.get("r1")!.bulletin).toBe("Ship it\u200b on Friday.");
    expect(h.card()).toMatchObject({ autoApplied: true, answered: "allow", aside: undefined });
    expect(h.service.undo({ ...h.place, requestId: proposal.requestId })).toMatchObject({ state: "undone" });
    expect(h.rooms.get("r1")!.bulletin).toBe("Ship it.");
  });

  it("is not used over a change made meanwhile, nor when the rules no longer allow it", async () => {
    const h = harness();
    const renamed = h.lay({ name: "Launch" }, "r1");
    h.rooms.get("r1")!.name = "The person's name";
    await expect(async () => renamed.use()).rejects.toThrow(/changed after this was asked for/);
    expect(h.rooms.get("r1")!.name).toBe("The person's name");
    const members = h.lay({ memberIds: ["chief"] }, "r1");
    h.refusal.mockReturnValue("no longer the Chief");
    await expect(async () => members.use()).rejects.toThrow("no longer the Chief");
    expect(h.rooms.get("r1")!.memberIds).toEqual(["chief", "ada"]);
  });

  it("removes a new room on Undo only while nobody has written in it", async () => {
    const h = harness();
    const proposal = h.lay({ name: "Links", bulletin: "", memberIds: ["chief", "ada"] });
    expect(h.rooms.size).toBe(1);
    await proposal.use();
    expect(h.rooms.size).toBe(2);
    h.used.mockReturnValueOnce(true);
    expect(h.service.undo({ ...h.place, requestId: proposal.requestId })).toMatchObject({ state: "invalid", error: expect.stringContaining("has written") });
    expect(h.rooms.size).toBe(2);
    expect(h.service.undo({ ...h.place, requestId: proposal.requestId })).toMatchObject({ state: "undone" });
    expect(h.rooms.size).toBe(1);
    expect(h.service.undo({ ...h.place, requestId: proposal.requestId })).toMatchObject({ state: "already_undone" });
  });

  it("does not undo over what the person changed since", async () => {
    const h = harness();
    const proposal = h.lay({ name: "Launch" }, "r1");
    await proposal.use();
    h.rooms.get("r1")!.name = "Mine";
    expect(h.service.undo({ ...h.place, requestId: proposal.requestId })).toMatchObject({ state: "invalid", stale: true });
    expect(h.rooms.get("r1")!.name).toBe("Mine");
    const both = h.lay({ name: "Launch", bulletin: "Faster." }, "r1");
    await both.use();
    Object.assign(h.rooms.get("r1")!, { name: "Mine again" });
    expect(h.service.undo({ ...h.place, requestId: both.requestId })).toMatchObject({ state: "undone", partly: true });
    expect(h.rooms.get("r1")).toMatchObject({ name: "Mine again", bulletin: "Ship it." });
    expect(h.card()).toMatchObject({ undone: true, undonePartly: true });
  });

  it("asks the fixed rules anew each time", () => {
    const h = harness();
    const proposal = h.lay({ memberIds: ["chief", "ada", "max"] }, "r1");
    expect(proposal.personOnly()).toBeNull();
    h.personOnly.mockReturnValue("room-level");
    expect(proposal.personOnly()).toBe("room-level");
  });

  it("can be taken up or refused by the person later, once", () => {
    const h = harness();
    const { requestId } = h.lay({ name: "Launch" }, "r1");
    expect(h.service.resolve({ ...h.place, requestId, behavior: "allow" })).toMatchObject({ state: "applied", roomId: "r1" });
    expect(h.rooms.get("r1")!.name).toBe("Launch");
    expect(h.card()).toMatchObject({ answered: "allow", aside: undefined, dismissed: undefined });
    expect(h.service.resolve({ ...h.place, requestId, behavior: "deny" })).toMatchObject({ state: "already_settled", behavior: "allow" });
    const second = h.lay({ name: "Other" }, "r1").requestId;
    expect(h.service.resolve({ ...h.place, requestId: second, behavior: "deny" })).toMatchObject({ state: "denied" });
    expect(h.rooms.get("r1")!.name).toBe("Launch");
    expect(h.service.resolve({ ...h.place, requestId: "elsewhere", behavior: "allow" })).toBeNull();
  });

  it("refuses at once what changes nothing or is not allowed", () => {
    const h = harness();
    expect(() => h.lay({ name: "Release" }, "r1")).toThrow("Nothing would change");
    h.refusal.mockReturnValue("not your room");
    expect(() => h.lay({ name: "Launch" }, "r1")).toThrow("not your room");
    expect(h.messages).toEqual([]);
  });
});
