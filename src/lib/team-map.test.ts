import { describe, expect, it } from "vitest";

import { setLocale } from "./i18n";
import { buildTeamMapEdges, buildTeamMapSections, teamMapBotCount, teamMapAction, teamMapCounts, teamMapLast, teamMapLiveThread, teamMapModel, teamMapStatusLabel, teamMapWhere, type TeamMapSnapshot } from "./team-map";

const bots = [
  { id: "chief", name: "Atlas", section: "Work", chiefOfStaff: true, busy: true },
  { id: "maker", name: "Pixel", section: "Work" },
  { id: "home", name: "Mochi" },
  { id: "archived", name: "Old", hidden: true },
];

describe("team map projection", () => {
  it("shows persisted empty teams alongside legacy bot membership", () => {
    expect(buildTeamMapSections(bots, ["Empty", "Work"]).map(({ key, members }) => [key, members.length]))
      .toEqual([["Work", 1], ["", 1], ["Empty", 0]]);
  });
  it("groups visible bots by section and separates chiefs", () => {
    expect(buildTeamMapSections(bots)).toEqual([
      { key: "Work", name: "Work", chiefs: [bots[0]], members: [bots[1]] },
      { key: "", name: "General", chiefs: [], members: [bots[2]] },
    ]);
  });

  it("keeps the unsectioned team distinct from a section literally named General", () => {
    const projected = buildTeamMapSections([
      { id: "none", name: "Unsectioned" },
      { id: "named", name: "Named", section: " General " },
    ]);
    expect(projected.map(({ key, name }) => ({ key, name }))).toEqual([
      { key: "", name: "General" },
      { key: "General", name: "General" },
    ]);
  });

  it("keeps one edge per pair and gives live work priority", () => {
    const snapshot: TeamMapSnapshot = {
      collaborations: [{ groupId: "channel", botIds: ["chief", "maker"], lastAt: 10 }],
      queued: [{ sourceBotId: "chief", targetBotId: "maker", reason: "design" }],
      running: [{ sourceBotId: "chief", targetBotId: "maker", threadId: "task" }],
    };
    expect(buildTeamMapEdges(bots, snapshot)).toEqual([
      { sourceBotId: "chief", targetBotId: "maker", state: "running", groupId: undefined, threadId: "task" },
    ]);
  });

  it("keeps the work thread of a queued handoff so the row can open it", () => {
    const snapshot: TeamMapSnapshot = {
      collaborations: [],
      queued: [{ sourceBotId: "chief", targetBotId: "home", threadId: "home-task" }],
      running: [],
    };
    expect(buildTeamMapEdges(bots, snapshot)).toEqual([
      { sourceBotId: "chief", targetBotId: "home", state: "queued", threadId: "home-task" },
    ]);
  });

  it("filters archived endpoints", () => {
    const snapshot: TeamMapSnapshot = {
      collaborations: [{ groupId: "old", botIds: ["chief", "archived"], lastAt: 10 }],
      queued: [],
      running: [],
    };
    expect(buildTeamMapEdges(bots, snapshot)).toEqual([]);
  });
});

describe("team map header", () => {
  it("counts one bot in the singular", () => {
    setLocale("en");
    expect(teamMapBotCount(1)).toBe("1 bot");
    expect(teamMapBotCount(0)).toBe("0 bots");
    expect(teamMapBotCount(2)).toBe("2 bots");
  });
});

describe("the thread a team map card opens", () => {
  it("opens the thread waiting on the person first, then the busiest newest turn", () => {
    expect(teamMapLiveThread({ tasks: [
      { threadId: "busy", busy: true, turnStartedAt: 20 },
      { threadId: "asks", activity: "waiting-on-you" },
    ] })).toBe("asks");
    expect(teamMapLiveThread({ tasks: [
      { threadId: "older", busy: true, turnStartedAt: 10 },
      { threadId: "newer", activity: "working", turnStartedAt: 30 },
      { threadId: "idle" },
    ] })).toBe("newer");
  });

  it("names no thread for an idle bot, so the card opens the bot as its row would", () => {
    expect(teamMapLiveThread({ tasks: [{ threadId: "a" }, { threadId: "b", activity: "idle" }] })).toBeUndefined();
    expect(teamMapLiveThread({})).toBeUndefined();
  });
});

describe("live cards (UI-33)", () => {
  it("words the status from the sidebar's ring", () => {
    setLocale("en");
    expect([teamMapStatusLabel("working"), teamMapStatusLabel("needs_you"), teamMapStatusLabel("failed"), teamMapStatusLabel(null)])
      .toEqual(["Working", "Needs you", "Failed", "Idle"]);
  });

  it("counts working, need you and idle, and failed only when there is one", () => {
    expect(teamMapCounts(["working", "working", "needs_you", "needs_you", "needs_you"])).toBe("2 working, 3 need you, 0 idle");
    expect(teamMapCounts(["working", "failed", null])).toBe("1 working, 0 need you, 1 failed, 1 idle");
  });

  it("names the model that ran; with routing on and none reported, Auto, never the bot's old fixed model", () => {
    const label = (id: string) => (id === "fixture-large" ? "Fixture Large" : id);
    expect(teamMapModel({ actual: "fixture-large", routed: true, fixed: "fixture-small", label })).toEqual({ text: "Fixture Large", source: "actual" });
    expect(teamMapModel({ actual: "fixture-other", routed: false, fixed: "fixture-small", label })).toEqual({ text: "fixture-other", source: "actual" });
    expect(teamMapModel({ actual: null, routed: true, fixed: "fixture-large", label })).toEqual({ text: "Auto", source: "auto" });
    expect(teamMapModel({ actual: undefined, routed: false, fixed: "fixture-large", label })).toEqual({ text: "Fixture Large", source: "fixed" });
  });

  it("says where: the room by name, else the bot's own thread", () => {
    const bot = { tasks: [{ threadId: "t1", title: "Fix failing test" }] };
    const rooms = [{ id: "r1", name: "Launch" }];
    expect(teamMapWhere({ threadId: "rt", roomId: "r1" }, bot, rooms)).toBe("In Launch");
    expect(teamMapWhere({ threadId: "t1" }, bot, rooms)).toBe("In Fix failing test");
    expect(teamMapWhere(null, bot, rooms)).toBeNull();
    expect(teamMapWhere({ threadId: "gone" }, bot, rooms)).toBeNull();
  });

  it("words the last result, and only how it ended for a teammate's stream", () => {
    const ago = () => "2 min ago";
    expect(teamMapLast({ ok: true, at: 1, text: "Found the cart bug\nmore detail" }, ago)).toBe("Last: Found the cart bug, 2 min ago");
    expect(teamMapLast({ ok: false, at: 1 }, ago)).toBe("Last: Failed, 2 min ago");
    expect(teamMapLast({ ok: true, at: 1 }, ago)).toBe("Last: Finished, 2 min ago");
    expect(teamMapLast(null, ago)).toBeNull();
  });

  it("gives each state its one button", () => {
    expect(teamMapAction("needs_you", "Pepper")).toBe("Answer Pepper");
    expect(teamMapAction("working", "Scout")).toBe("Watch Scout");
    expect(teamMapAction("failed", "Quill")).toBe("See what failed");
    expect(teamMapAction(null, "Hazel")).toBe("Open Hazel");
  });
});
