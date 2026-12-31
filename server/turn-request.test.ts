import { describe, expect, it } from "vitest";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { MORE_TOOLS } from "./drivers/more-tools.ts";
import { withPinnedCore, type PinnedCore } from "./knowledge/pinned.ts";
import { CREDENTIAL_PROMPT, LEARN_PROMPT, PROFILE_PROMPT, ROUTINE_PROMPT, THREADS_PROMPT } from "./system-prompt.ts";
import { hatteraTools, turnRequest, type Mounted } from "./turn-request.ts";

const env = (more: Record<string, string> = {}) => ({ OMB_BOT_ID: "ann", OMB_ROOM_TURN: "1", OMB_OWN_THREAD_CREATION: "1", OMB_MORE_TOOLS: "1", ...more });
const request = (mounted: Mounted, given: Parameters<typeof turnRequest>[0]["given"] = {}) =>
  turnRequest({ identity: "You are Ann.", instructions: "", mounted, given });
const ids = (built: ReturnType<typeof turnRequest>) => built.sections.map((section) => section.id);

describe("turnRequest", () => {
  it("sends the sections in one order, whatever order they are given in", () => {
    const built = request({ agents: true, recall: true, data: true }, { memory: " M", "user-profile": " U", coordination: " T" });
    expect(ids(built)).toEqual(["persona", "user-profile", "data", "coordination", "credential", "recall", "routine", "profile", "memory"]);
    expect(built.text).toBe(built.sections.map((section) => section.text).join(""));
  });

  it("speaks of a tool only to a turn that has it", () => {
    expect(ids(request({}))).toEqual(["persona"]);
    expect(ids(request({ recall: true, threads: true }))).toEqual(["persona"]);
    expect(ids(request({ servers: ["mail"], browser: true, computer: "box" }))).toEqual(["persona", "computer", "mcp", "browser"]);
    expect(request({ agents: true }).text).not.toContain(LEARN_PROMPT);
    expect(request({ agents: true, skills: true }).text).toContain(LEARN_PROMPT);
    expect(request({ agents: true }).text).not.toContain(THREADS_PROMPT);
    expect(request({ agents: true, threads: true }).text).toContain(CREDENTIAL_PROMPT + THREADS_PROMPT);
  });

  it("does not repeat the rules a room says in its identity", () => {
    const text = request({ agents: true, skills: true, rulesInIdentity: true }).text;
    for (const rule of [CREDENTIAL_PROMPT, ROUTINE_PROMPT, PROFILE_PROMPT, LEARN_PROMPT]) expect(text).not.toContain(rule);
  });

  it("keeps what changes during a chat out of the half that lasts", () => {
    const quiet = request({ agents: true }, { memory: " old" });
    const later = request({ agents: true }, { memory: " new", recent: " 2h ago", "missing-apps": " Mail is away." });
    expect(later.stable).toBe(quiet.stable);
    expect(later.volatile).toBe(" Mail is away. 2h ago new");
    expect(later.weighs.stableHash).toBe(quiet.weighs.stableHash);
  });

  it("lets memory's pinned part stand in for its sections", () => {
    const core = { text: " PINNED", tokens: 2, cut: 0 } as unknown as PinnedCore;
    const built = turnRequest({ identity: "I", instructions: "", mounted: { agents: true, recall: true }, given: { memory: " M" }, pinned: (parts) => withPinnedCore(parts, core) });
    expect(ids(built)).toContain("pinned-memory");
    expect(ids(built)).not.toContain("memory");
    expect(ids(built)).not.toContain("recall");
  });

  it("weighs the tools with the text", () => {
    const tools = { env: env() };
    const built = request({ agents: true, tools });
    expect(built.weighs).toMatchObject({ stable: Buffer.byteLength(built.stable), volatile: 0, tools: built.tools.bytes });
    expect(built.tools.bytes).toBeGreaterThan(10_000);
    expect(request({ agents: true }).weighs.tools).toBe(0);
  });
});

describe("hatteraTools", () => {
  it("lists what the process lists, and names what waits", () => {
    const all = availableTools(catalogProfileFromEnv(env())).map((tool) => tool.name);
    const { listed, waiting } = hatteraTools(env());
    const names = listed.map((tool) => tool.name);
    expect(names).toContain(MORE_TOOLS);
    expect([...names.filter((name) => name !== MORE_TOOLS), ...waiting].sort()).toEqual([...all].sort());
    expect(hatteraTools(env({ OMB_MORE_TOOLS: "0" })).waiting).toEqual([]);
  });

  it("tells one kind of bot from another, not one chat from another", () => {
    const first = hatteraTools(env({ OMB_THREAD_ID: "a", OMB_COMMS_TOKEN: "x" }));
    expect(hatteraTools(env({ OMB_THREAD_ID: "b", OMB_COMMS_TOKEN: "y" }))).toBe(first);
    expect(hatteraTools(env({ OMB_CHIEF_OF_STAFF: "1" })).bytes).toBeGreaterThan(first.bytes);
  });
});
