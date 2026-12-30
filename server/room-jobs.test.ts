// Who takes over the work in a group message (room-jobs.ts), for any team.
import { describe, expect, it } from "vitest";

import { jobRoomPrompt, notTheTaker, ROOM_JOB_RULE, roomKeeperRule, roomKeepers, workNote, workTakers } from "./room-jobs.ts";

const bot = (id: string) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) });
const [ada, ben, cleo] = [bot("ada"), bot("ben"), bot("cleo")];
const noLead = () => false;

describe("who takes over the work in a group message", () => {
  it("is the one bot answering it", () => {
    expect([...workTakers([ben], [], noLead)]).toEqual(["ben"]);
  });

  it("is each bot the message names, lead or not", () => {
    expect([...workTakers([ben], [ben], (id) => id === "ada")]).toEqual(["ben"]);
    expect([...workTakers([ben, cleo], [ben, cleo], (id) => id === "ada")]).toEqual(["ben", "cleo"]);
  });

  it("is only the lead when everyone answers, else only the first", () => {
    expect([...workTakers([ada, ben, cleo], [], (id) => id === "cleo")]).toEqual(["cleo"]);
    expect([...workTakers([ada, ben, cleo], [], noLead)]).toEqual(["ada"]);
  });

  it("is nobody when nobody answers", () => expect(workTakers([], [], noLead).size).toBe(0));
});

describe("when a message opens a thread", () => {
  it("is the exception: talk and small things stay in the room, a follow-up goes on with its job", () => {
    const at = (words: string) => { expect(ROOM_JOB_RULE).toContain(words); return ROOM_JOB_RULE.indexOf(words); };
    const order = [at("most messages need no thread"), at("Answer here"), at("goes on in that job's thread"), at("Start a new job"), at("belongs to none of them")];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("who keeps a room's bulletin", () => {
  it("is each member that leads, else the bot chosen to answer there, else only the person", () => {
    expect([...roomKeepers(["ada", "ben"], (id) => id === "ben", "ada")]).toEqual(["ben"]);
    expect([...roomKeepers(["ada", "ben"], (id) => id === "cleo", "ada")]).toEqual(["ada"]);
    expect([...roomKeepers(["ada", "ben"], noLead, "cleo")]).toEqual([]);
    expect([...roomKeepers(["ada", "ben"], noLead)]).toEqual([]);
  });

  it("is told to decide itself, and to leave a critical change to the person", () => {
    expect(roomKeeperRule("room-1")).toContain('room_id "room-1", action set_bulletin');
    expect(roomKeeperRule("room-1")).toContain("critical enough that the person should decide, do not make it");
  });
});

describe("what a job's own thread is told of its room", () => {
  it("is the bulletin every turn in the room carries, and the keeper's rule for the keeper", () => {
    const room = { name: 'Check"out', bulletin: "  Prices are in cents.\n" };
    expect(jobRoomPrompt(room)).toBe('\n\nThis conversation is work from the room "Check\\"out". Room bulletin (shared instructions for everyone):\nPrices are in cents.');
    expect(jobRoomPrompt(room, "KEEP IT")).toContain("in cents.\nKEEP IT");
    expect(jobRoomPrompt({ name: "Checkout", bulletin: " " }, "KEEP IT")).toContain("KEEP IT");
    expect(jobRoomPrompt({ name: "Checkout", bulletin: " " })).toBe("");
  });
});

describe("what each bot is told", () => {
  it("is nothing when it answers alone", () => expect(workNote("ada", [ada], new Set(["ada"]))).toBe(""));

  it("says who takes the work over, to that bot and to the others", () => {
    const takers = new Set(["ben"]);
    expect(workNote("ben", [ada, ben], takers)).toContain("You take over any work in it");
    expect(workNote("ada", [ada, ben], takers)).toContain("@Ben takes over any work in it");
    expect(workNote("ada", [ada, ben], takers)).toContain("start no work yourself");
  });

  it("splits a message that names several, with one owner for what is unclear", () => {
    const takers = new Set(["ada", "ben"]);
    for (const id of ["ada", "ben"]) expect(workNote(id, [ada, ben], takers)).toContain("only the part meant for you; if it is not clear whose a part is, it is @Ada's");
    expect(workNote("cleo", [ada, ben, cleo], takers)).toContain("@Ada and @Ben take over");
  });

  it("says nothing to one brought in by whoever took the work over", () => {
    expect(workNote("cleo", [ada, ben], new Set(["ben", "cleo"]))).toBe("");
    // Brought in by one that did not, it is told who has the work.
    expect(workNote("cleo", [ada, ben], new Set(["ben"]))).toContain("@Ben takes over");
  });

  it("says why another bot's job was not sent", () => {
    expect(notTheTaker(["Ben"])).toContain("Nothing was sent: @Ben takes over");
  });
});
