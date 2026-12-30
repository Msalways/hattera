// Who takes over the work in a group message (room-jobs.ts), for any team.
import { describe, expect, it } from "vitest";

import { notTheTaker, workNote, workTakers } from "./room-jobs.ts";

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

  it("says why another bot's job was not sent", () => {
    expect(notTheTaker(["Ben"])).toContain("Nothing was sent: @Ben takes over");
  });
});
