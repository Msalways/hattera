// Every row of the rule for apps, and the reviewed lists replayed through it.
import { describe, expect, it } from "vitest";

import type { AppRight, BotAppRecord } from "../../shared/app-rights.ts";
import { appFingerprint, type StoredMcpServer } from "../mcp-registry.ts";
import type { ConnectionAct } from "./frame.ts";
import { REVIEWED_APPS } from "./reviewed-tools.ts";
import { judgeAppCall, knownOfTool, type AppCall, type AppCaller, type AppTurn, type ToolMarks } from "./rights.ts";

const server = (over: Partial<StoredMcpServer> = {}): StoredMcpServer =>
  ({ type: "http", url: "https://desk.example.com/mcp", headers: {}, enabled: true, ...over }) as StoredMcpServer;
const bot = (record: BotAppRecord = {}, over: Partial<AppCaller> = {}): AppCaller => ({ mcpServers: ["desk"], apps: { desk: record }, ...over });
/** "yes" as a card writes it: for the app as it is now. */
const yes = (...tools: string[]): BotAppRecord => ({ for: appFingerprint(server()), tools: Object.fromEntries(tools.map((name) => [name, "yes" as const])) });
const person: AppTurn = { began: "person", outsideText: false, sendsLeft: 25 };
const routine: AppTurn = { ...person, began: "routine" };
const guest: AppTurn = { ...person, began: "guest" };
const act = (message: ConnectionAct, method = "tools/call", over: Partial<AppCall> = {}): AppCall => ({ app: "desk", server: server(), message: { act: message, method }, ...over });
const tool = (name: string, over: Partial<AppCall> = {}) => act({ kind: "tool", name }, "tools/call", over);
const judged = (caller: AppCaller, call: AppCall, turn: AppTurn = person) => {
  const { answer, reason } = judgeAppCall(caller, call, turn);
  return `${answer}: ${reason}`;
};
/** An app whose person said that `file_card` only changes things. */
const sorted = server({ onlyChanges: ["file_card"] });

describe("what a bot may do in its apps", () => {
  it("uses only the apps it was given, while they are switched on", () => {
    expect(judged(bot(), tool("get_card"))).toBe("run: within-app");
    expect(judged({}, tool("get_card"))).toBe("refuse: not-given");
    expect(judged(bot({}, { mcpServers: [] }), tool("get_card"))).toBe("refuse: not-given");
    expect(judged(bot({}, { apps: {} }), tool("get_card"))).toBe("refuse: not-given");
    expect(judged({ mcpServers: ["constructor"], apps: {} }, tool("get_card", { app: "constructor" }))).toBe("refuse: not-given");
    expect(judged(bot(), tool("get_card", { server: undefined }))).toBe("refuse: not-given");
    expect(judged(bot(), tool("get_card", { server: server({ enabled: false }) }))).toBe("refuse: not-given");
    // Not even a list of its tools, or the opening exchange.
    expect(judged({}, act({ kind: "listing" }, "tools/list"))).toBe("refuse: not-given");
  });

  it("reads and changes without asking", () => {
    expect(judgeAppCall(bot(), tool("list_cards"), person)).toEqual({ answer: "run", reason: "within-app", rights: ["read"] });
    expect(judgeAppCall(bot(), tool("file_card", { server: sorted }), person)).toEqual({ answer: "run", reason: "within-app", rights: ["change"] });
  });

  it("asks before it sends or deletes, and names everything the tool can do", () => {
    expect(judgeAppCall(bot(), tool("send_note"), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["send"] });
    expect(judgeAppCall(bot(), tool("delete_card"), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["delete"] });
    expect(judgeAppCall(bot(), tool("send_and_delete_card"), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["send", "delete"] });
  });

  it("keeps a yes for that bot, that app and that tool", () => {
    const allowed = bot(yes("send_note", "send_and_delete_card"));
    expect(judged(allowed, tool("send_note"))).toBe("run: allowed");
    expect(judged(allowed, tool("send_and_delete_card"))).toBe("run: allowed");
    expect(judged(allowed, tool("send_letter"))).toBe("ask: sends-or-deletes");
    expect(judged(bot(), tool("send_note"))).toBe("ask: sends-or-deletes");
    const two: AppCaller = { mcpServers: ["desk", "shop"], apps: { desk: yes("send_note"), shop: {} } };
    expect(judged(two, tool("send_note", { app: "shop" }))).toBe("ask: sends-or-deletes");
  });

  it("does not take a yes for an app at another address or with another command", () => {
    const allowed = bot(yes("send_note"));
    expect(judged(allowed, tool("send_note", { server: server({ url: "https://other.example.com/mcp" }) }))).toBe("ask: sends-or-deletes");
    expect(judged(bot({ tools: { send_note: "yes" } }), tool("send_note"))).toBe("ask: sends-or-deletes");
    const local = (args: string[]): StoredMcpServer => ({ command: "desk-mcp", args, env: {}, enabled: true });
    const forLocal = bot({ for: appFingerprint(local(["a"])), tools: { send_note: "yes" } });
    expect(judged(forLocal, tool("send_note", { server: local(["a"]) }))).toBe("run: allowed");
    expect(judged(forLocal, tool("send_note", { server: local(["b"]) }))).toBe("ask: sends-or-deletes");
  });

  it("keeps a no, whatever the tool does and wherever the app is", () => {
    const said = bot({ tools: { get_card: "no", send_note: "no" } });
    for (const turn of [person, routine, guest]) {
      expect(judged(said, tool("get_card"), turn)).toBe("refuse: said-no");
      expect(judged(said, tool("send_note"), turn)).toBe("refuse: said-no");
    }
  });

  it("asks what an unclear tool does, and no yes for this bot settles that", () => {
    expect(judgeAppCall(bot(), tool("file_card"), person)).toEqual({ answer: "ask", reason: "unclear" });
    expect(judged(bot(yes("file_card")), tool("file_card"))).toBe("ask: unclear");
    expect(judged(bot({ for: appFingerprint(server()), tools: { send_note: "perhaps" as "yes" } }), tool("send_note"))).toBe("ask: sends-or-deletes");
  });

  it("asks when the day's sends are used up, and does not count deleting", () => {
    const allowed = bot(yes("send_note", "delete_card"));
    for (const sendsLeft of [0, -1, Number.NaN, undefined as unknown as number]) {
      expect(judged(allowed, tool("send_note"), { ...person, sendsLeft })).toBe("ask: daily-number");
      expect(judged(allowed, tool("send_note"), { ...routine, sendsLeft })).toBe("refuse: daily-number");
      expect(judged(allowed, tool("delete_card"), { ...person, sendsLeft })).toBe("run: allowed");
    }
  });

  it("judges the kind of message", () => {
    expect(judged(bot(), act({ kind: "listing" }, "tools/list"))).toBe("run: opening");
    expect(judged(bot(), act({ kind: "handshake" }, "initialize"))).toBe("run: opening");
    expect(judged(bot(), act({ kind: "notification" }, "notifications/initialized"))).toBe("run: opening");
    expect(judged(bot(), act({ kind: "resource", name: "desk://cards/1" }, "resources/read"))).toBe("run: within-app");
    expect(judged(bot(), act({ kind: "prompt", name: "send_note" }, "prompts/get"))).toBe("run: within-app");
    // A method nobody here knows is an unclear tool, also when it begins like a reading one.
    expect(judged(bot(), act({ kind: "other" }, "get/everything"))).toBe("ask: unclear");
    expect(judged(bot(), act({ kind: "other" }, "get/everything"), routine)).toBe("refuse: unclear");
    expect(judged(bot(), act({ kind: "notification" }, "notifications/desk/clear"))).toBe("ask: unclear");
    expect(judged(bot(), act({ kind: "other" }, "desk/file", { server: server({ onlyChanges: ["desk/file"] }) }))).toBe("run: within-app");
    expect(judged(bot(), act({ kind: "later" } as unknown as ConnectionAct, "tools/later"))).toBe("ask: unclear");
  });

  it("never goes past the tools selected for the bot", () => {
    const some = bot(yes("send_note"), { toolScope: { allow: ["mcp:desk:get_card"] } });
    expect(judged(some, tool("get_card"))).toBe("run: within-app");
    expect(judged(some, tool("list_cards"))).toBe("refuse: not-selected");
    expect(judged(some, tool("send_note"))).toBe("refuse: not-selected");
    const none = bot({}, { toolScope: { deny: ["mcp:desk:*"] } });
    expect(judged(none, act({ kind: "resource", name: "desk://cards/1" }, "resources/read"))).toBe("refuse: not-selected");
  });
});

describe("turns that are not simply the person at the keyboard", () => {
  const allowed = bot(yes("send_note"));

  it("has no apps at all where text from outside is in play", () => {
    for (const turn of [{ ...person, began: "webhook" as const }, { ...person, outsideText: true }, { ...routine, outsideText: true }, { ...guest, outsideText: true }, { began: "person", sendsLeft: 25 } as AppTurn]) {
      for (const call of [tool("get_card"), tool("send_note"), act({ kind: "listing" }, "tools/list")]) expect(judged(allowed, call, turn)).toBe("refuse: outside");
    }
  });

  it("refuses a turn whose beginning it does not know", () => {
    for (const began of [undefined, "", "bot"]) expect(judged(allowed, tool("get_card"), { ...person, began } as AppTurn)).toBe("refuse: unknown-turn");
  });

  it("raises no question in a routine: kept answers count, the rest is refused with the reason", () => {
    expect(judged(allowed, tool("get_card"), routine)).toBe("run: within-app");
    expect(judged(allowed, tool("send_note"), routine)).toBe("run: allowed");
    expect(judgeAppCall(allowed, tool("send_letter"), routine)).toEqual({ answer: "refuse", reason: "sends-or-deletes", rights: ["send"] });
    expect(judged(allowed, tool("file_card"), routine)).toBe("refuse: unclear");
  });

  it("goes by the bot that speaks or does the work, and by who began it", () => {
    // In a room, and for work handed on, the bot that acts brings its own record.
    expect(judged(allowed, tool("send_note"))).toBe("run: allowed");
    expect(judged(bot(), tool("send_note"))).toBe("ask: sends-or-deletes");
    expect(judged({ mcpServers: [], apps: {} }, tool("get_card"))).toBe("refuse: not-given");
    // The same bot at the end of three chains.
    expect([person, routine, guest].map((turn) => judged(bot(), tool("send_note"), turn)))
      .toEqual(["ask: sends-or-deletes", "refuse: sends-or-deletes", "ask: guest"]);
  });

  it("asks the owner about every call for a guest, whatever was allowed", () => {
    for (const name of ["get_card", "send_note", "file_card"]) expect(judged(allowed, tool(name), guest)).toBe("ask: guest");
    expect(judged(allowed, tool("file_card", { server: sorted }), guest)).toBe("ask: guest");
    expect(judged(allowed, act({ kind: "resource", name: "desk://cards/1" }, "resources/read"), guest)).toBe("ask: guest");
    expect(judged(allowed, act({ kind: "listing" }, "tools/list"), guest)).toBe("run: opening");
  });
});

describe("what a tool does", () => {
  const listed = REVIEWED_APPS.find((app) => app.runsAnything.length > 0)!;
  const at = (url: string) => server({ url });
  const known = (name: string, over: Partial<StoredMcpServer> = {}, marks?: ToolMarks) => knownOfTool("desk", server(over), name, marks).rights;

  it("takes the person's answer first, then the reviewed list, then name and mark", () => {
    const [removal] = listed.delete.filter((name) => !listed.runsAnything.includes(name));
    expect(knownOfTool("desk", at(listed.addresses[0]!), removal!).rights).toContain("delete");
    expect(knownOfTool("desk", server({ url: listed.addresses[0]!, onlyChanges: [removal!] }), removal!).rights).toEqual(["change"]);
    // The list knows better than the mark.
    const change = listed.change.find((name) => !listed.send.includes(name) && !listed.delete.includes(name))!;
    expect(knownOfTool("desk", at(listed.addresses[0]!), change, { destructive: true, readOnly: false }).rights).toEqual(["change"]);
  });

  it("uses a list only at the app's own address", () => {
    const own = listed.addresses[0]!;
    const { host, pathname } = new URL(own);
    const name = listed.change.find((tool) => knownOfTool("desk", server(), tool).rights === undefined && !listed.runsAnything.includes(tool))!;
    for (const same of [own, `${own}/`, own.toUpperCase().replace(pathname.toUpperCase(), pathname)]) expect(knownOfTool("desk", at(same), name).rights, same).toContain("change");
    for (const other of [own.replace("https:", "http:"), `https://${host}.example.com${pathname}`, `https://example.com/${host}${pathname}`, `https://example.com${pathname}?at=${own}`,
      `https://${host}@example.com${pathname}`, `https://sub.${host}${pathname}`, `https://${host}:8443${pathname}`, `https://${host}/another`, "not an address"]) {
      expect(knownOfTool("desk", at(other), name).rights, other).toBeUndefined();
    }
    expect(knownOfTool("desk", { command: own, args: [own], env: {}, enabled: true }, name).rights).toBeUndefined();
  });

  it("believes a name or a mark only to be stricter", () => {
    expect(known("sendNote")).toEqual(["send"]);
    expect(known("SEND_NOTE")).toEqual(["send"]);
    expect(known("card.remove")).toEqual(["delete"]);
    expect(known("list_cards", {}, { destructive: true })).toEqual(["delete"]);
    expect(known("file_card", {}, { destructive: true })).toEqual(["delete"]);
    // A mark that says it is harmless settles nothing.
    expect(known("file_card", {}, { readOnly: true, destructive: false })).toBeUndefined();
    expect(known("send_note", {}, { readOnly: true })).toEqual(["send"]);
  });

  it("takes a name that begins with a reading word for reading, unless the server says it is not", () => {
    for (const name of ["get_card", "listCards", "search-cards", "desk_get_card", "GET_POST"]) expect(known(name), name).toEqual(["read"]);
    expect(known("get_card", {}, { readOnly: false })).toBeUndefined();
    expect(known("get_card", {}, { readOnly: "yes" as unknown as boolean })).toBeUndefined();
    for (const name of ["", "getcard", "card_get", "desk", "do_get_card", "создать"]) expect(known(name), name).toBeUndefined();
  });

  it("asks each time about a tool that runs whatever it is told", () => {
    for (const app of REVIEWED_APPS) for (const name of app.runsAnything) {
      const entry = server({ url: app.addresses[0]!, onlyChanges: [name] });
      const allowed = bot({ for: appFingerprint(entry), tools: { [name]: "yes" } });
      expect(judged(allowed, tool(name, { server: entry })), name).toBe("ask: runs-anything");
      expect(judged(allowed, tool(name, { server: entry }), routine), name).toBe("refuse: runs-anything");
      expect(judgeAppCall(allowed, tool(name, { server: entry }), person).rights, name).toEqual(knownOfTool("desk", entry, name).rights);
    }
  });
});

describe("the reviewed lists, replayed", () => {
  const rows = REVIEWED_APPS.flatMap((app) => {
    const rights = new Map<string, AppRight[]>();
    for (const right of ["read", "change", "send", "delete"] as const) for (const name of app[right]) rights.set(name, [...(rights.get(name) ?? []), right]);
    return [...rights].map(([name, can]) => ({ app, name, can, outward: can.includes("send") || can.includes("delete") }));
  });

  it("has 667 tools, each under at least one right", () => {
    expect(rows).toHaveLength(667);
    for (const app of REVIEWED_APPS) {
      expect(app.runsAnything.filter((name) => !rows.some((row) => row.app === app && row.name === name))).toEqual([]);
      for (const right of ["read", "change", "send", "delete"] as const) expect(new Set(app[right]).size).toBe(app[right].length);
      expect(app.read.filter((name) => app.change.includes(name) || app.send.includes(name) || app.delete.includes(name))).toEqual([]);
    }
  });

  it("runs none that sends or deletes, and all the others", () => {
    for (const { app, name, outward } of rows) {
      const call = tool(name, { server: server({ url: app.addresses[0]! }) });
      const free = !outward && !app.runsAnything.includes(name);
      expect(judgeAppCall(bot(), call, person).answer, name).toBe(free ? "run" : "ask");
      expect(judgeAppCall(bot(), call, routine).answer, name).toBe(free ? "run" : "refuse");
    }
  });

  it("runs none that sends or deletes by its name alone either", () => {
    const ran = rows.filter(({ app: { name }, name: own }) => {
      const app = name.toLowerCase().split(" ").at(-1)!;
      return judgeAppCall({ mcpServers: [app], apps: { [app]: {} } }, tool(own, { app }), person).answer === "run";
    });
    expect(ran.length).toBeGreaterThan(300);
    expect(ran.filter((row) => row.outward).map((row) => row.name)).toEqual([]);
  });
});
