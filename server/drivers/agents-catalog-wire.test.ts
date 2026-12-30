// What the agents proxy puts on the wire for `tools/list`, pinned byte for
// byte and measured.
//
// Two jobs:
//
// 1. GOLDEN. Every engine turns this JSON into its provider's function-call
//    format, and a schema that changes shape in passing has broken production
//    before (#544: a `oneOf` mangled by a provider's conversion). So the exact
//    serialized result is checked in for every mount profile the harness can
//    ask for, and a refactor of the proxy has to reproduce it to the byte.
//    The proxy is spawned the way a driver's mcpServers entry spawns it, from
//    source and from the esbuild bundle every packaged build ships, so "the
//    same bytes" is a statement about the real process, not about a helper.
//
// 2. WIRE SIZE. The catalog is sent to the model on every turn. The often
//    quoted "~37 KB" was a count of indented source, not of this JSON. The
//    numbers printed here are the real ones, and the budget below fails CI
//    when a profile grows by more than 2%.
//
// Changing a tool on purpose: run this file once with
// UPDATE_AGENTS_CATALOG_GOLDENS=1, review the golden diff like any other wire
// change, and move BUDGET_BASELINE by hand. The baseline is deliberately not
// rewritten by the update run: growth should be a decision somebody typed.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitForExit } from "../testing/cleanup.ts";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROXY_SOURCE = join(HERE, "agents-proxy.ts");
const GOLDENS = join(HERE, "agents-catalog-goldens");
const UPDATE = process.env.UPDATE_AGENTS_CATALOG_GOLDENS === "1";

interface Profile {
  /** Which full golden every tool of this profile must be found in. */
  family: "direct" | "room" | "external" | "knowledge";
  env: Record<string, string>;
}

const flag = (on: boolean) => (on ? "1" : "0");

/** Every combination server/index.ts agentsIntegration() can produce, plus the
 * standing external runtime (docs/self-hosting.md), which sets only its own
 * switch. "room+own-thread" is an ordinary direct chat, on every turn of it;
 * "room" is a group room's turn. A name without "+non-chief" is a Chief of Staff's
 * turn, which mounts the most. */
function profiles(): Record<string, Profile> {
  const all: Record<string, Profile> = {};
  for (const chief of [true, false]) {
    for (const room of [false, true]) {
      for (const ownThread of room ? [false, true] : [false]) {
        for (const skills of [false, true]) {
          for (const shared of [false, true]) {
            for (const voice of [false, true]) {
              const name = [room ? "room" : "direct", ownThread && "own-thread", skills && "skills", shared && "shared", voice && "voice", !chief && "non-chief"]
                .filter(Boolean).join("+");
              all[name] = {
                family: room ? "room" : "direct",
                env: {
                  OMB_ROOM_TURN: flag(room),
                  OMB_OWN_THREAD_CREATION: flag(ownThread),
                  OMB_SKILL_AUTHORING_ENABLED: flag(skills),
                  OMB_SHARED_COMPUTERS_ENABLED: flag(shared),
                  OMB_VOICE_NOTES: flag(voice),
                  OMB_CHIEF_OF_STAFF: flag(chief),
                },
              };
            }
          }
        }
      }
    }
  }
  // A Cloud home is one more switch on top of any of these; its fullest
  // profiles are pinned, and differ from their family only where the test
  // below says they may.
  for (const name of ["direct+skills+shared+voice", "room+own-thread+skills+shared+voice", "direct+skills+shared+voice+non-chief", "room+own-thread+skills+shared+voice+non-chief"]) {
    all[`${name}+cloud-home`] = { family: all[name]!.family, env: { ...all[name]!.env, OMB_CLOUD_HOME: "1" } };
  }
  // Knowledge K-13: after the owner's switch, the three knowledge tools in
  // place of v1's memory tools, on the fullest direct profile.
  all["direct+skills+shared+voice+knowledge"] = { family: "knowledge", env: { ...all["direct+skills+shared+voice"]!.env, OMB_KNOWLEDGE_TOOLS: "1" } };
  all.external = { family: "external", env: { OMB_EXTERNAL_RUNTIME: "1" } };
  // The external switch wins over every other one; pin that it still does.
  all["external+everything"] = {
    family: "external",
    env: {
      OMB_EXTERNAL_RUNTIME: "1",
      OMB_ROOM_TURN: "1",
      OMB_OWN_THREAD_CREATION: "1",
      OMB_SKILL_AUTHORING_ENABLED: "1",
      OMB_SHARED_COMPUTERS_ENABLED: "1",
      OMB_VOICE_NOTES: "1",
      OMB_CLOUD_HOME: "1",
      OMB_CHIEF_OF_STAFF: "1",
    },
  };
  return all;
}

const PROFILES = profiles();
/** Refused by the server to every bot that is not a Chief of Staff. */
const CHIEF_ONLY_TOOLS = ["create_bot", "list_team_setup", "propose_team_setup", "propose_bot_deletion", "create_room", "manage_room", "retry_thread", "stop_thread", "cancel_request"];
/** Their for_bot_id, changing another bot, is a Chief's alone. */
const CHIEF_TARGET_TOOLS = ["propose_profile", "propose_model"];
const CHIEF_PROFILE_TARGET = " A Chief of Staff may pass for_bot_id (from list_bots) for a requested change to another bot in its section.";
/** The profile of each family that mounts the most: checked in whole, as
 * readable JSON. Every other profile is a by-name subset of one of these and
 * is pinned by tool names, byte count and sha256 in profiles.json. */
const FULL = { direct: "direct+skills+shared+voice", room: "room+own-thread+skills+shared+voice", external: "external", knowledge: "direct+skills+shared+voice+knowledge" } as const;
/** Knowledge K-13 (R9): the three tools, and v1's memory tools they replace. */
const KNOWLEDGE_TOOLS = ["knowledge_search", "knowledge_get", "knowledge_note"];
const V1_MEMORY_TOOLS = ["memory_update", "memory_log", "session_search", "propose_team_memory"];
/** The three knowledge tools' schemas together, on the wire (K-13). */
const KNOWLEDGE_SCHEMA_LIMIT = 2_500;

/** Bytes measured when the budget was last set. A profile may not exceed this
 * by more than 2%, and may not undercut it by more than 2% either: a smaller
 * catalog is the goal, so lock the win in by lowering the number. */
// F1 (routed hand-offs), raised on purpose: the direct non-chief profiles by
// about 771 bytes of earlier base growth plus 285 bytes for the hand-off
// tools' optional `role` field; the external profiles by 190 bytes for it.
// Then every profile, on purpose: by 557 to 909 bytes for `decisions` on each
// hand-off tool (server/routing/decisions.ts), beside earlier growth within the 2%.
const BUDGET_BASELINE: Record<string, number> = {
  "direct": 51244,
  "direct+voice": 51985,
  "direct+shared": 52989,
  "direct+shared+voice": 53730,
  "direct+skills": 53297,
  "direct+skills+voice": 54038,
  "direct+skills+shared": 55042,
  "direct+skills+shared+voice": 55783,
  "room": 50330,
  "room+voice": 51071,
  "room+shared": 52075,
  "room+shared+voice": 52816,
  "room+skills": 52383,
  "room+skills+voice": 53124,
  "room+skills+shared": 54128,
  "room+skills+shared+voice": 54869,
  "room+own-thread": 51679,
  "room+own-thread+voice": 52420,
  "room+own-thread+shared": 53424,
  "room+own-thread+shared+voice": 54165,
  "room+own-thread+skills": 53732,
  "room+own-thread+skills+voice": 54473,
  "room+own-thread+skills+shared": 55477,
  "room+own-thread+skills+shared+voice": 56218,
  "direct+skills+shared+voice+cloud-home": 54838,
  "room+own-thread+skills+shared+voice+cloud-home": 55273,
  "direct+non-chief": 40361,
  "direct+voice+non-chief": 41102,
  "direct+shared+non-chief": 42106,
  "direct+shared+voice+non-chief": 42847,
  "direct+skills+non-chief": 42414,
  "direct+skills+voice+non-chief": 43155,
  "direct+skills+shared+non-chief": 44159,
  "direct+skills+shared+voice+non-chief": 44900,
  "room+non-chief": 39447,
  "room+voice+non-chief": 40188,
  "room+shared+non-chief": 41192,
  "room+shared+voice+non-chief": 41933,
  "room+skills+non-chief": 41500,
  "room+skills+voice+non-chief": 42241,
  "room+skills+shared+non-chief": 43245,
  "room+skills+shared+voice+non-chief": 43986,
  "room+own-thread+non-chief": 40796,
  "room+own-thread+voice+non-chief": 41537,
  "room+own-thread+shared+non-chief": 42541,
  "room+own-thread+shared+voice+non-chief": 43282,
  "room+own-thread+skills+non-chief": 42849,
  "room+own-thread+skills+voice+non-chief": 43590,
  "room+own-thread+skills+shared+non-chief": 44594,
  "room+own-thread+skills+shared+voice+non-chief": 45335,
  "direct+skills+shared+voice+non-chief+cloud-home": 43955,
  "room+own-thread+skills+shared+voice+non-chief+cloud-home": 44390,
  "direct+skills+shared+voice+knowledge": 51793,
  "external": 3777,
  "external+everything": 3777,
};

const RPC_PREFIX = '{"jsonrpc":"2.0","id":1,"result":';

/** The exact `result` text of one tools/list answer from a freshly spawned
 * proxy. Sliced out of the raw stdout line, never re-serialized. */
async function toolsListWire(entry: string, env: Record<string, string>): Promise<string> {
  // A developer shell (or an Hattera turn running this suite) can carry
  // OMB_* switches of its own; the profile must be the only source.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OMB_")));
  const child = spawn(process.execPath, [entry], {
    env: { ...inherited, OMB_HARNESS_URL: "http://127.0.0.1:9", OMB_BOT_ID: "bot-golden", OMB_THREAD_ID: "thread-golden", OMB_COMMS_TOKEN: "unused", OMB_TURN_DEPTH: "0", ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline !== -1) resolve(buffer.slice(0, newline));
      });
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`agents proxy exited (${code}) before answering tools/list`)));
      // stdin stays open until the answer is read: closing it makes the proxy
      // exit, and on Windows a pipe write still in flight is lost with it.
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    });
    expect(line.startsWith(RPC_PREFIX) && line.endsWith("}")).toBe(true);
    return line.slice(RPC_PREFIX.length, -1);
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
  }
}

async function wireForEveryProfile(entry: string): Promise<Record<string, string>> {
  const names = Object.keys(PROFILES);
  const wires = await Promise.all(names.map((name) => toolsListWire(entry, PROFILES[name]!.env)));
  return Object.fromEntries(names.map((name, index) => [name, wires[index]!]));
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Tool = { name: string };
const toolsOf = (wire: string) => (JSON.parse(wire) as { tools: Tool[] }).tools;

const goldenPath = (family: keyof typeof FULL) => join(GOLDENS, `${family}-full.tools-list.json`);
const manifestPath = join(GOLDENS, "profiles.json");
// Goldens are stored pretty-printed so a wire change reads as a diff, and are
// compared after JSON.parse, so a CRLF checkout on Windows cannot fail them.
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

const manifestOf = (wires: Record<string, string>) =>
  Object.fromEntries(Object.entries(wires).map(([name, wire]) => [
    name,
    { bytes: bytes(wire), sha256: sha256(wire), tools: toolsOf(wire).map((tool) => tool.name) },
  ]));

let wires: Record<string, string> = {};

beforeAll(async () => {
  wires = await wireForEveryProfile(PROXY_SOURCE);
  if (UPDATE) {
    for (const family of Object.keys(FULL) as (keyof typeof FULL)[]) writeJson(goldenPath(family), JSON.parse(wires[FULL[family]]!));
    writeJson(manifestPath, manifestOf(wires));
  }
}, 120_000);

describe("agents proxy tools/list golden", () => {
  it("round-trips through JSON.parse unchanged, so a parsed golden can stand for the bytes", () => {
    for (const wire of Object.values(wires)) expect(JSON.stringify(JSON.parse(wire))).toBe(wire);
  });

  it.each(Object.keys(FULL) as (keyof typeof FULL)[])("%s: the fullest profile is byte-identical to its golden", (family) => {
    const golden = readJson(goldenPath(family));
    const wire = wires[FULL[family]]!;
    // Structural first: a readable diff naming the tool and field that moved.
    expect(JSON.parse(wire)).toEqual(golden);
    // Then the bytes: key order and number formatting included.
    expect(wire).toBe(JSON.stringify(golden));
  });

  it("every profile matches its pinned tool names, byte count and sha256", () => {
    expect(manifestOf(wires)).toEqual(readJson(manifestPath));
  });

  it("two bots with the same tools send the same bytes, so an engine's cache serves both", async () => {
    const name = "room+own-thread";
    expect(await toolsListWire(PROXY_SOURCE, { ...PROFILES[name]!.env, OMB_BOT_ID: "bot-other", OMB_THREAD_ID: "thread-other" })).toBe(wires[name]);
  });

  it("every profile is a by-name subset of its family's full golden, tool bytes included", () => {
    for (const [name, profile] of Object.entries(PROFILES)) {
      const full = new Map(toolsOf(wires[FULL[profile.family]]!).map((tool) => [tool.name, JSON.stringify(tool)]));
      for (const tool of toolsOf(wires[name]!)) {
        // A Cloud home's own select_computer is pinned by the next test, and
        // a non-Chief's propose_profile and propose_model by the one after.
        if (profile.env.OMB_CLOUD_HOME === "1" && tool.name === "select_computer") continue;
        if (profile.env.OMB_CHIEF_OF_STAFF === "0" && CHIEF_TARGET_TOOLS.includes(tool.name)) continue;
        expect(JSON.stringify(tool), `${name}: ${tool.name}`).toBe(full.get(tool.name));
      }
    }
  });

  it("shows a Cloud home's bots no Local VM and no this computer, and every other server both", () => {
    type SelectTool = Tool & { inputSchema: { properties: { surface: { enum: string[]; description: string } } } };
    const select = (wire: string) => toolsOf(wire).find((tool) => tool.name === "select_computer") as SelectTool;
    const cloudHome = Object.keys(PROFILES).filter((name) => name.endsWith("+cloud-home"));
    expect(cloudHome).toHaveLength(4);
    for (const name of cloudHome) {
      const desktop = wires[name.slice(0, -"+cloud-home".length)]!;
      const names = toolsOf(wires[name]!).map((tool) => tool.name);
      expect(names).toEqual(toolsOf(desktop).map((tool) => tool.name).filter((tool) => tool !== "vm_exec"));
      expect(select(desktop).inputSchema.properties.surface.enum).toEqual(["auto", "cloud", "vm", "local", "browser"]);
      expect(toolsOf(desktop).map((tool) => tool.name)).toContain("vm_exec");
      const surface = select(wires[name]!).inputSchema.properties.surface;
      expect(surface.enum).toEqual(["auto", "cloud", "browser"]);
      expect(surface.description).not.toMatch(/\b(?:vm|local) =/);
    }
  });

  it("shows only a Chief of Staff the Chief-only tools, and for_bot_id on another bot's profile or model", () => {
    // Every route behind these refuses a bot that is not a Chief, so the rest
    // are not shown them; otherwise the two catalogs are the same to the byte.
    type SchemaTool = Tool & { description: string; inputSchema: { properties: Record<string, unknown> } };
    const nonChief = Object.keys(PROFILES).filter((name) => PROFILES[name]!.env.OMB_CHIEF_OF_STAFF === "0");
    expect(nonChief).toHaveLength(26);
    for (const name of nonChief) {
      const chiefTools = toolsOf(wires[name.replace("+non-chief", "")]!) as SchemaTool[];
      const tools = new Map((toolsOf(wires[name]!) as SchemaTool[]).map((tool) => [tool.name, tool]));
      expect(chiefTools.map((tool) => tool.name)).toEqual(expect.arrayContaining(CHIEF_ONLY_TOOLS));
      expect([...tools.keys()], name).toEqual(chiefTools.map((tool) => tool.name).filter((tool) => !CHIEF_ONLY_TOOLS.includes(tool)));
      for (const chiefTool of chiefTools.filter((tool) => tools.has(tool.name))) {
        let expected: SchemaTool = chiefTool;
        if (CHIEF_TARGET_TOOLS.includes(chiefTool.name)) {
          const { for_bot_id: forBotId, ...properties } = chiefTool.inputSchema.properties;
          expect(forBotId, `${name}: ${chiefTool.name}`).toBeDefined();
          expected = { ...chiefTool, description: chiefTool.description.replace(CHIEF_PROFILE_TARGET, ""), inputSchema: { ...chiefTool.inputSchema, properties } };
        }
        expect(JSON.stringify(tools.get(chiefTool.name)), `${name}: ${chiefTool.name}`).toBe(JSON.stringify(expected));
      }
      expect(chiefTools.find((tool) => tool.name === "propose_profile")!.description).toContain(CHIEF_PROFILE_TARGET);
      expect(JSON.stringify(CHIEF_TARGET_TOOLS.map((tool) => tools.get(tool)))).not.toContain("for_bot_id");
      // Any bot may ask to change a reachable section peer's routine.
      for (const routine of ["propose_routine", "propose_routine_action"]) {
        expect(tools.get(routine)!.inputSchema.properties, `${name}: ${routine}`).toHaveProperty("for_bot_id");
      }
    }
    // A standing external runtime is shown none of them, Chief or not.
    expect(wires["external+everything"]).toBe(wires.external);
  });

  it("shows the knowledge tools in place of v1's memory tools after the switch, in under 2,500 bytes (K-13)", () => {
    const v1 = toolsOf(wires[FULL.direct]!).map((tool) => tool.name);
    const switched = toolsOf(wires[FULL.knowledge]!);
    expect(v1).toEqual(expect.arrayContaining(V1_MEMORY_TOOLS));
    expect(switched.map((tool) => tool.name)).toEqual([...v1.filter((name) => !V1_MEMORY_TOOLS.includes(name)), ...KNOWLEDGE_TOOLS]);
    const knowledge = switched.filter((tool) => KNOWLEDGE_TOOLS.includes(tool.name));
    expect(knowledge.reduce((sum, tool) => sum + bytes(JSON.stringify(tool)), 0)).toBeLessThan(KNOWLEDGE_SCHEMA_LIMIT);
    for (const [name, wire] of Object.entries(wires)) {
      if (name !== FULL.knowledge) expect(toolsOf(wire).some((tool) => KNOWLEDGE_TOOLS.includes(tool.name)), name).toBe(false);
    }
  });

  it("tells a bot that what the person says in a 1:1 is remembered without a note, so a kept note never shadows it (memory fix 22)", () => {
    const note = toolsOf(wires[FULL.knowledge]!).find((tool) => tool.name === "knowledge_note") as Tool & { description: string };
    expect(note.description).toContain("What the person tells you in a 1:1 is remembered without a note.");
  });

  it("is what the catalog module computes in-process, so another front end mounts the same tools", () => {
    for (const [name, profile] of Object.entries(PROFILES)) {
      const tools = availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot-golden", ...profile.env }));
      expect(JSON.stringify({ tools }), name).toBe(wires[name]);
    }
  });

  it("writes the routine fields out identically in both routine tools", () => {
    // One source constant, serialized in full twice: see the wire-size table
    // for what that costs, and the next test for why it is not a $ref.
    type RoutineTool = Tool & { inputSchema: { properties: Record<string, unknown> & { changes: { properties: Record<string, unknown> } } } };
    const tools = new Map(toolsOf(wires[FULL.direct]!).map((tool) => [tool.name, tool as RoutineTool]));
    const created = tools.get("propose_routine")!.inputSchema.properties;
    const changed = tools.get("propose_routine_action")!.inputSchema.properties.changes.properties;
    expect(Object.keys(changed).length).toBeGreaterThan(0);
    for (const field of Object.keys(changed)) expect(JSON.stringify(created[field]), field).toBe(JSON.stringify(changed[field]));
    expect(Object.keys(created).slice(0, Object.keys(changed).length)).toEqual(Object.keys(changed));
  });

  it("uses no JSON-Schema keyword a provider conversion is known to drop or mangle", () => {
    // #544. Reuse in the source is one constant referenced twice; on the wire
    // the schema stays written out in full, with no indirection or branches.
    for (const [name, wire] of Object.entries(wires)) {
      expect(wire.match(/"(\$ref|\$defs|definitions|oneOf|anyOf|allOf)":/g), name).toBeNull();
    }
  });
});

describe("agents proxy tools/list from the packaged bundle", () => {
  let directory = "";
  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("serves the same bytes with no source tree beside it", async () => {
    // Same esbuild options as scripts/bundle-server.mjs, which produces the
    // dist-server/ that the desktop app, the npm package and the container
    // image all copy whole. The proxy runs as its own process there, so every
    // module it imports has to be inlined into this one file.
    directory = realpathSync(mkdtempSync(join(tmpdir(), "omb-agents-proxy-bundle-")));
    await build({
      entryPoints: [PROXY_SOURCE],
      bundle: true,
      platform: "node",
      target: "node20",
      format: "esm",
      outbase: join(HERE, ".."),
      outdir: directory,
      logLevel: "silent",
    });
    const bundled = join(directory, "drivers", "agents-proxy.js");
    expect(existsSync(bundled)).toBe(true);
    expect(readFileSync(bundled, "utf8")).not.toMatch(/from\s+["']\.{1,2}\//);
    expect(await wireForEveryProfile(bundled)).toEqual(wires);
  }, 120_000);
});

describe("agents proxy tools/list wire size", () => {
  it("prints per-tool and total UTF-8 bytes", () => {
    const shown = Object.values(FULL);
    const perTool = new Map<string, Record<string, number>>();
    for (const name of shown) {
      for (const tool of toolsOf(wires[name]!)) {
        perTool.set(tool.name, { ...perTool.get(tool.name), [name]: bytes(JSON.stringify(tool)) });
      }
    }
    const largest = (sizes: Record<string, number>) => Math.max(...Object.values(sizes));
    const rows = [...perTool.entries()].sort((a, b) => largest(b[1]) - largest(a[1]));
    const lines = [
      "agents proxy tools/list, UTF-8 bytes of the serialized result",
      "",
      "total per profile:",
      ...Object.entries(wires).map(([name, wire]) => `  ${String(bytes(wire)).padStart(6)}  ${String(toolsOf(wire).length).padStart(2)} tools  ${name}`),
      "",
      `per tool (${shown.join(" | ")}); every other profile is a by-name subset with identical tool bytes:`,
      ...rows.map(([tool, sizes]) => `  ${shown.map((name) => String(sizes[name] ?? "-").padStart(6)).join(" ")}  ${tool}`),
    ];
    console.log(lines.join("\n"));
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(Object.keys(PROFILES))("%s stays within 2% of its budget baseline", (name) => {
    const baseline = BUDGET_BASELINE[name];
    expect(baseline, `${name} has no BUDGET_BASELINE entry`).toBeTypeOf("number");
    const actual = bytes(wires[name]!);
    expect(actual, `${name} grew past its budget (${baseline} + 2%). Trim the catalog, or raise BUDGET_BASELINE on purpose.`)
      .toBeLessThanOrEqual(Math.floor(baseline! * 1.02));
    expect(actual, `${name} shrank by more than 2%. Lower BUDGET_BASELINE to ${actual} so the saving cannot creep back.`)
      .toBeGreaterThanOrEqual(Math.ceil(baseline! * 0.98));
  });
});
