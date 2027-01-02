import { describe, expect, it } from "vitest";
import { MEMORY_MAX_LINES, readMemoryFile, readMemoryTopic, updateMemory, writeMemoryFile } from "../workspace.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";

function context(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    botId: "bot-voice",
    threadId: "thread-voice",
    depth: 0,
    externalRuntime: false,
    coordinating: false,
    sharedComputers: false,
    client: {
      api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    },
    ...overrides,
  };
}

describe("send_voice_note", () => {
  it("refuses a missing or blank note with the shape a retry needs", async () => {
    for (const args of [{}, { text: "" }, { text: "   " }]) {
      const result = await callTool("send_voice_note", args, context());
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text).toContain("send_voice_note needs text");
    }
  });

  it("refuses a note over 1000 characters and reports the length", async () => {
    const result = await callTool("send_voice_note", { text: "a".repeat(1001) }, context());
    expect(result.isError).toBe(true);
    expect(result.text).toContain("1000 characters");
    expect(result.text).toContain("1001");
  });

  it("posts the trimmed verbatim note to the harness route", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("send_voice_note", { text: "  Ship it.  " }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Voice note recorded");
    expect(calls).toEqual([
      { path: "/api/internal/voice-note", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", text: "Ship it." } },
    ]);
  });

  it("surfaces missing voice setup as a tool error, never a thrown turn", async () => {
    const result = await callTool("send_voice_note", { text: "Hello" }, context({
      client: {
        api: async () => { throw new Error("Pick a voice in the agent profile."); },
        apiResponse: async () => ({ ok: false, status: 409, body: { error: "Pick a voice in the agent profile." } }),
      },
    }));
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Pick a voice in the agent profile.");
  });
});

describe("create_bot", () => {
  it("passes a working folder through to the internal create route", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("create_bot", { name: "Scout", role: "Ops", instructions: "Work.", cwd: "  /tmp/ops  " }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { id: "b1", name: "Scout", section: "Work" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      { path: "/api/internal/create-bot", body: { fromBotId: "bot-voice", fromThreadId: "thread-voice", name: "Scout", role: "Ops", instructions: "Work.", cwd: "/tmp/ops" } },
    ]);
  });
});

describe("a review chain's fields (slice 3a)", () => {
  const recording = () => {
    const calls: Array<{ path: string; body: any }> = [];
    const client = {
      api: async () => ({}),
      apiResponse: async (path: string, init?: RequestInit) => {
        calls.push({ path, body: JSON.parse(String(init?.body)) });
        return { ok: true, status: 200, body: { runId: "r1", status: "done", text: "ok" } };
      },
    };
    return { calls, client };
  };

  it("passes a review's verdict and findings, and a rework's finding responses, to the result route in its own shape", async () => {
    const { calls, client } = recording();
    await callTool("submit_result", { status: "done", summary: "s", verdict: "changes", findings: [{ severity: "blocking", text: "t", evidence: "e", repeats: "f1", breaks: "the brief line it breaks" }] }, context({ client }));
    await callTool("submit_result", { status: "done", summary: "s", finding_responses: [{ finding_id: "f1", response: "disputed", evidence: "a test" }] }, context({ client }));
    await callTool("submit_result", { status: "done", summary: "s" }, context({ client }));
    expect(calls.map((call) => [call.body.verdict, call.body.findings, call.body.findingResponses])).toEqual([
      ["changes", [{ severity: "blocking", text: "t", evidence: "e", repeats: "f1", breaks: "the brief line it breaks" }], undefined],
      [undefined, undefined, [{ findingId: "f1", response: "disputed", evidence: "a test" }]],
      [undefined, undefined, undefined],
    ]);
  });

  it("says the turn ends with a taken result only when the harness says so, in the same words either way", async () => {
    const submit = (status: number, body: Record<string, unknown>) => callTool("submit_result", { status: "done", summary: "s" }, context({ client: { api: async () => ({}), apiResponse: async () => ({ ok: status === 200, status, body }) } }));
    const taken = { runId: "r1", status: "done" };
    const [ends, goesOn, refused] = [await submit(200, { ...taken, endsTurn: true }), await submit(200, taken), await submit(409, { error: "already submitted", endsTurn: true })];
    expect(ends).toEqual({ ...goesOn, endsTurn: true });
    expect(goesOn).toEqual({ text: expect.stringContaining("Result recorded for run r1 (done).") });
    expect(refused).toEqual({ text: expect.stringContaining("already submitted"), isError: true });
  });

  it("passes integrate's accept_review through, run by run", async () => {
    const { calls, client } = recording();
    await callTool("integrate", { runs: ["r1"], accept_review: [{ run_id: "r1", reason: "tracked separately" }] }, context({ client }));
    expect(calls[0]).toEqual({ path: "/api/internal/integrate", body: { runs: ["r1"], acceptReview: [{ runId: "r1", reason: "tracked separately" }] } });
  });

  it("shows those fields only to a review's or a rework's worker", () => {
    const tools = (env: Record<string, string>) => availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "b", OMB_DELEGATED_RUN: "1", ...env }));
    const submit = (env: Record<string, string>) => Object.keys((tools(env).find((tool) => tool.name === "submit_result")!.inputSchema as { properties: object }).properties);
    expect(submit({})).not.toContain("verdict");
    expect(submit({})).not.toContain("finding_responses");
    expect(submit({ OMB_CHAIN_STEP: "review" })).toEqual(expect.arrayContaining(["verdict", "findings"]));
    expect(submit({ OMB_CHAIN_STEP: "review" })).not.toContain("finding_responses");
    expect(submit({ OMB_CHAIN_STEP: "rework" })).toContain("finding_responses");
    expect(submit({ OMB_CHAIN_STEP: "rework" })).not.toContain("verdict");
    // Only a delegated run's worker: the step means nothing elsewhere.
    expect(catalogProfileFromEnv({ OMB_CHAIN_STEP: "review" }).chainStep).toBeUndefined();
  });
});

describe("delegate", () => {
  it("passes wake through to the internal delegate route", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async (path, init) => {
        calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return { ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" } } };
      },
    };
    const args = { title: "T", bot_id: "w", brief: { goal: "g", done_check: "d", decisions: [] } };
    expect((await callTool("delegate", { ...args, wake: "each" }, context({ client }))).isError).toBeFalsy();
    await callTool("delegate", args, context({ client }));
    expect(calls.map((call) => [call.path, call.body.wake])).toEqual([["/api/internal/delegate", "each"], ["/api/internal/delegate", undefined]]);
  });

  it("ends the turn with the line for the person when the engine agreed, and otherwise has the lead tell them", async () => {
    let told: boolean | undefined;
    const sent: Record<string, unknown>[] = [];
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async (_path, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return { ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" }, ...(told === undefined ? {} : { told }) } };
      },
    };
    const args = { title: "T", bot_id: "w", brief: { goal: "g", done_check: "d", decisions: [] } };
    const plain = await callTool("delegate", args, context({ client }));
    expect([plain.endsTurn, plain.text]).toEqual([undefined, expect.stringContaining("Acknowledge it and finish your turn")]);
    told = true;
    const ended = await callTool("delegate", { ...args, tell: "The worker has it." }, context({ client }));
    expect([ended.endsTurn, ended.text]).toEqual([true, expect.stringContaining("The person is told")]);
    told = false;
    const goesOn = await callTool("delegate", { ...args, tell: "The worker has it." }, context({ client }));
    expect([goesOn.endsTurn, goesOn.text]).toEqual([undefined, expect.stringContaining("tell the person yourself")]);
    expect(sent.map((body) => body.tell)).toEqual([undefined, "The worker has it.", "The worker has it."]);
  });

  it("passes risk, risk_reason and the old high_risk through for the server to check, and says when an area raised the risk (slice 2)", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let risk: Record<string, unknown> = { level: "low", source: "lead", reason: "a typo" };
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async (path, init) => {
        calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return { ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" }, risk } };
      },
    };
    const args = { title: "T", bot_id: "w", brief: { goal: "g", done_check: "d", files: ["server/billing/a.ts"], decisions: [] } };
    const plain = await callTool("delegate", { ...args, risk: "low", risk_reason: "a typo" }, context({ client }));
    expect(plain.text).not.toContain("Its risk is");
    risk = { level: "high", source: "area", reason: "the brief names server/billing/a.ts, in risk area server/billing/** (high)" };
    const raised = await callTool("delegate", { ...args, high_risk: "yes" }, context({ client }));
    expect(raised.text).toContain("Its risk is high: the brief names server/billing/a.ts, in risk area server/billing/** (high).");
    await callTool("route_preview", { role: "verifier", profile: { risk: "high", risk_reason: "auth", high_risk: true } }, context({ client }));
    expect(calls.map((call) => [call.body.risk, call.body.riskReason, call.body.highRisk])).toEqual([["low", "a typo", undefined], [undefined, undefined, "yes"], ["high", "auth", true]]);
  });
});

describe("a fix mark (0084)", () => {
  it("passes related_run and fixes_related through on delegate and coordinate_bots, for the server to check", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const record = async (path: string, init?: RequestInit) => {
      calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return { ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" } } };
    };
    const client: ToolCallContext["client"] = { api: async (path, init) => (await record(path, init)).body, apiResponse: record };
    await callTool("delegate", { title: "T", bot_id: "w", brief: { goal: "g", done_check: "d", decisions: [] }, related_run: "r0", fixes_related: true }, context({ client }));
    await callTool("coordinate_bots", { bot_ids: ["w"], message: "fix it", decisions: [], related_run: "r0", fixes_related: true }, context({ client }));
    expect(calls.map((call) => [call.path, call.body.relatedRun, call.body.fixesRelated])).toEqual([
      ["/api/internal/delegate", "r0", true], ["/api/internal/coordinate-bots", "r0", true],
    ]);
  });
});

describe("delegate's note on a level Hattera raised", () => {
  it("is one line when it raised it, and nothing else otherwise", async () => {
    const levelNote = "It counts as normal, not easy: 3 of the last 4 checked results of such work were wrong.";
    const args = { title: "T", role: "builder", brief: { goal: "g", done_check: "d", decisions: [] } };
    const reply = async (more: Record<string, unknown>) => (await callTool("delegate", args, context({ client: { api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" }, ...more } }) } }))).text;
    for (const more of [{}, { state: "waiting" }]) {
      const plain = await reply(more);
      const noted = await reply({ ...more, levelNote });
      expect(noted).toContain(levelNote);
      expect(noted.replace(` ${levelNote}`, "")).toBe(plain);
    }
  });
});

describe("delegate's manual QA note (slice 3b, D7)", () => {
  it("adds the server's one line when Hattera already reviews the work, and nothing otherwise", async () => {
    let note: string | undefined = "Hattera already reviews run r0's work: in review (review run r9). This manual check goes ahead; if it only repeats that review, you need not pay for it twice.";
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Checker", threadId: "t1", requested: { instanceId: "i", model: "m" }, ...(note ? { reviewNote: note } : {}) } }),
    };
    const args = { title: "T", role: "verifier", related_run: "r0", brief: { goal: "check r0", done_check: "a verdict", decisions: [] } };
    const noted = await callTool("delegate", args, context({ client }));
    expect(noted.isError).toBeFalsy();
    expect(noted.text).toContain(` ${note}`);
    note = undefined;
    expect((await callTool("delegate", args, context({ client }))).text).not.toContain("already reviews");
  });
});

describe("delegate's no-reviewer note (reviewer lookup 4.4)", () => {
  it("adds the server's sentence when no bot can review the work for the lead, waiting or started", async () => {
    const note = "No bot can review this work for you now (the verifier role has no bot Hattera may use for you), so if its result needs review at risk high, the review waits until the owner binds one, and Hattera asks the owner in Needs you then.";
    for (const waiting of [false, true]) {
      const client: ToolCallContext["client"] = {
        api: async () => ({}),
        apiResponse: async () => ({ ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Builder", threadId: "t1", requested: { instanceId: "i", model: "m" }, reviewerNote: note,
          ...(waiting ? { state: "waiting", waitingOn: { role: "builder" }, position: 1 } : {}) } }),
      };
      const delegated = await callTool("delegate", { title: "T", role: "builder", brief: { goal: "build it", done_check: "tests pass", decisions: [] } }, context({ client }));
      expect(delegated.text).toContain(` ${note}`);
    }
  });
});

describe("review groups (slice 3b, C3)", () => {
  const recording = (body: Record<string, unknown>) => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async (path, init) => {
        calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return { ok: true, status: 201, body };
      },
    };
    return { calls, client };
  };

  it("passes delegate's review_group through and says the slice's review waits for request_review", async () => {
    const { calls, client } = recording({ runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" }, reviewGroup: "checkout" });
    const done = await callTool("delegate", { title: "T", bot_id: "w", brief: { goal: "g", done_check: "d", decisions: [] }, review_group: "checkout" }, context({ client }));
    expect(calls[0]!.body.reviewGroup).toBe("checkout");
    expect(done.text).toContain('It is in review group "checkout": its review waits for request_review');
  });

  it("sends request_review's group and integration to its internal route, and shows the server's text", async () => {
    const { calls, client } = recording({ text: "Review group \"checkout\": Hattera reviews the integration" });
    const done = await callTool("request_review", { group: "checkout", workspace_id: "w1" }, context({ client }));
    await callTool("request_review", { group: "checkout", project: "shop", component: "web" }, context({ client }));
    expect(calls).toEqual([
      { path: "/api/internal/request-review", body: { group: "checkout", workspaceId: "w1" } },
      { path: "/api/internal/request-review", body: { group: "checkout", project: "shop", component: "web" } },
    ]);
    expect(done.text).toContain("Hattera reviews the integration");
  });

  it("shows request_review to a lead with the routing spine on, never to a delegated run's worker", () => {
    const names = (env: Record<string, string>) => availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "b", ...env })).map((tool) => tool.name);
    expect(names({ OMB_ROUTING_SPINE: "1" })).toContain("request_review");
    expect(names({})).not.toContain("request_review");
    expect(names({ OMB_ROUTING_SPINE: "1", OMB_DELEGATED_RUN: "1" })).not.toContain("request_review");
  });
});

describe("coordinate_bots", () => {
  it("passes which job it is about, that it is a job, and how hard it is", async () => {
    const bodies: Record<string, unknown>[] = [];
    const client: ToolCallContext["client"] = {
      api: async (_path, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return { receipts: [] };
      },
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    };
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Add trains.", decisions: [], thread_id: "job-1", job: true, difficulty: "easy", difficulty_reason: "one line" }, context({ client }));
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Which one?", decisions: [] }, context({ client }));
    expect(bodies[0]).toMatchObject({ botIds: ["b"], roomThreadId: "job-1", job: true, difficulty: "easy", difficultyReason: "one line" });
    expect(bodies[1]).not.toHaveProperty("job");
  });

  it("passes a lead's ask risk and risk_reason to the internal route (slice 2)", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const client: ToolCallContext["client"] = {
      api: async (path, init) => {
        calls.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return { receipts: [] };
      },
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    };
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Check the refund path.", decisions: [], risk: "high", risk_reason: "refunds" }, context({ client }));
    expect(calls).toEqual([expect.objectContaining({ path: "/api/internal/coordinate-bots", body: expect.objectContaining({ risk: "high", riskReason: "refunds" }) })]);
  });
});

describe("propose_checks", () => {
  it("sends the project and each command's kind, argv and why to the internal route, and nothing else", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("propose_checks", {
      project: "hattera", commands: [{ kind: "test", argv: ["pnpm", "test"], why: "Tests pass.", cwd: "/" }],
    }, context({
      client: {
        api: async () => ({}),
        apiResponse: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { ok: true, status: 201, body: { proposalId: "p1", commands: 1 } };
        },
      },
    }));
    expect(calls).toEqual([{ path: "/api/internal/propose-checks", body: { project: "hattera", commands: [{ kind: "test", argv: ["pnpm", "test"], why: "Tests pass." }] } }]);
    expect(result.text).toContain("Nothing runs until the owner approves them");
  });
});

describe("add_mcp_server", () => {
  it("posts the arguments and tells the model the server was saved off", async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const result = await callTool("add_mcp_server", {
      name: "notes",
      command: "npx",
      args: ["-y", "notes-mcp"],
      env: { NOTES_TOKEN: "super-secret" },
    }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { name: "notes", enabled: false, transport: "command", target: "npx", envKeys: ["NOTES_TOKEN"], headerKeys: [] };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(result.text).toContain("Saved MCP server “notes” (command npx) switched off.");
    expect(result.text).toContain("MCP server settings");
    expect(result.text).toContain("runs that command on their computer");
    expect(result.text).toContain("NOTES_TOKEN");
    expect(result.text).not.toContain("super-secret");
    expect(calls).toEqual([{
      path: "/api/internal/mcp-servers",
      body: { name: "notes", command: "npx", args: ["-y", "notes-mcp"], env: { NOTES_TOKEN: "super-secret" } },
    }]);
  });

  it("returns the route's error sentence without echoing a secret", async () => {
    const result = await callTool("add_mcp_server", {
      name: "docs",
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer hidden" },
      enabled: true,
    }, context({
      client: {
        api: async () => { throw new Error("A bot cannot change the on/off switch. The server is saved off, and only the user can turn it on in MCP server settings."); },
        apiResponse: async () => ({ ok: false, status: 400, body: {} }),
      },
    }));
    expect(result).toEqual({
      text: "A bot cannot change the on/off switch. The server is saved off, and only the user can turn it on in MCP server settings.",
      isError: true,
    });
    expect(result.text).not.toContain("hidden");
  });
});

describe("propose_profile", () => {
  it("rejects a non-boolean toggle without proposing the valid half", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx = context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    });
    const result = await callTool("propose_profile", { description: "Calmer replies.", notifications: "on" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("propose_profile notifications and speakReplies must be true or false.");
    expect(calls).toEqual([]);
  });

  it("passes boolean toggles through with the other fields", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("propose_profile", { description: "Calmer replies.", notifications: false, speakReplies: true, reason: "Use calmer replies." }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return {};
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      {
        path: "/api/internal/profile-requests",
        body: {
          fromBotId: "bot-voice",
          fromThreadId: "thread-voice",
          changes: { description: "Calmer replies.", notifications: false, speakReplies: true },
          reason: "Use calmer replies.",
        },
      },
    ]);
  });
});

describe("memory_update", () => {
  // The harness route, in process: the real updateMemory behind the tool.
  const harness = (botId: string): ToolCallContext["client"] => ({
    api: async () => ({}),
    apiResponse: async (_path, init) => {
      const body = JSON.parse(String(init?.body));
      const result = updateMemory(botId, { action: body.action, text: body.text, oldText: body.oldText }, { source: 'chat "Turn"' });
      return { ok: result.ok, status: result.ok ? 200 : result.code === "conflict" ? 409 : 400, body: result };
    },
  });

  it("saves every note in a turn on a full file, saying what moved to the archive, and never closes the tool", async () => {
    const bot = "bot-memory-full";
    writeMemoryFile(bot, Array.from({ length: MEMORY_MAX_LINES }, (_, i) => `- 2026-09-01 · old ${i}\n`).join(""));
    const ctx = context({ botId: bot, client: harness(bot) });
    // refusals of another kind (a stale passage) do not close it either
    for (let i = 0; i < 4; i += 1) {
      const stale = await callTool("memory_update", { action: "remove", old_text: "no such passage" }, ctx);
      expect(stale).toMatchObject({ isError: true });
    }
    for (let i = 0; i < 10; i += 1) {
      const result = await callTool("memory_update", { action: "append", text: `note ${i}` }, ctx);
      expect(result.isError, result.text).toBeFalsy();
      expect(result.text).toMatch(new RegExp(`^Memory updated\\. Entry: - \\d{4}-\\d{2}-\\d{2} · from chat "Turn" · note ${i}\\n`));
      expect(result.text).toMatch(new RegExp(`\\nTo stay within what loads each session, moved 1 older entry to memory/archive\\.md \\(session_search finds them\\):\\n- 2026-09-01 · old ${i}$`));
    }
    const text = readMemoryFile(bot).text;
    for (let i = 0; i < 10; i += 1) expect(text).toContain(` · note ${i}\n`);
    expect(readMemoryTopic(bot, "archive.md")).toContain("- 2026-09-01 · old 9 · moved");
  });

  it("names only the first few entries a write moved, each by its first line, and counts the rest", async () => {
    const bot = "bot-memory-grown";
    // a file grown far past the budget by hand: one write moves hundreds
    const grown = Array.from({ length: 600 }, (_, i) => `- 2026-09-01 · old ${i}`);
    grown[0] = "- 2026-08-01 · Deploy command:\n  ```sh\n  railway up\n  ```";
    writeMemoryFile(bot, `${grown.join("\n")}\n`);
    const result = await callTool("memory_update", { action: "append", text: "one more" }, context({ botId: bot, client: harness(bot) }));
    expect(result.isError).toBeFalsy();
    expect(result.text.split("\nTo stay")[1]).toBe(
      " within what loads each session, moved 401 older entries to memory/archive.md (session_search finds them):\n" +
      "- 2026-08-01 · Deploy command:\n- 2026-09-01 · old 1\n- 2026-09-01 · old 2\n- 2026-09-01 · old 3\n- 2026-09-01 · old 4\n…and 396 more",
    );
    expect(readMemoryTopic(bot, "archive.md")).toContain("- 2026-08-01 · Deploy command: · moved");
  });

  it("tells the bot plainly when hand-written lines fill what loads", async () => {
    const bot = "bot-memory-hand";
    writeMemoryFile(bot, Array.from({ length: MEMORY_MAX_LINES }, (_, i) => `- note ${i}\n`).join(""));
    const result = await callTool("memory_update", { action: "append", text: "kept anyway" }, context({ botId: bot, client: harness(bot) }));
    expect(result.isError).toBeFalsy();
    expect(result.text).toMatch(/^Memory updated\. Entry: - \d{4}-\d{2}-\d{2} · from chat "Turn" · kept anyway\nSaved, but the lines that never move out of MEMORY\.md \(hand-written ones, health and safety facts\) fill what loads each session, so the newest entries do not load\. Ask the person to trim MEMORY\.md in Settings\.$/);
    expect(readMemoryFile(bot).text).toContain(" · kept anyway\n");
  });
});

describe("propose_team_memory", () => {
  it.each(["person", "place", "decision", "term"])("sends the %s proposal with exact identity and never claims immediate publication", async (kind) => {
    const calls: Array<{ path: string; body: any }> = [];
    const result = await callTool("propose_team_memory", { kind, name: "  Fixture name  ", detail: "  Unreviewed detail  ", aliases: ["Alias"] }, context({
      client: {
        api: async (path, init) => {
          calls.push({ path, body: JSON.parse(String(init?.body)) });
          return { status: "proposed", requestId: "proposal-fixture", summary: "Needs admin review" };
        },
        apiResponse: async () => ({ ok: true, status: 200, body: {} }),
      },
    }));
    expect(result.isError).not.toBe(true);
    expect(result.text).toMatch(/confirm|wait/i);
    expect(result.text).not.toContain("Remembered for the team");
    expect(calls).toEqual([{ path: "/api/internal/team-memory", body: {
      fromBotId: "bot-voice", fromThreadId: "thread-voice", kind, name: "Fixture name", detail: "Unreviewed detail", aliases: ["Alias"],
    } }]);
  });
});

describe("a run's project in the lead's views (rnd/project-scope-plan.md 4.2, 4.4)", () => {
  it("delegate's reply names the run's project as the server labels it", async () => {
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async () => ({ ok: true, status: 201, body: { runId: "r1", title: "T", botName: "Worker", threadId: "t1", requested: { instanceId: "i", model: "m" },
        project: "project: shop (this thread's project)" } }),
    };
    const reply = await callTool("delegate", { title: "T", bot_id: "w", project: "shop", brief: { goal: "g", done_check: "d", decisions: [] } }, context({ client }));
    expect(reply.text).toContain("[thread id: t1]. Its project: shop (this thread's project).");
  });

  it("list_runs passes the project filter through", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async (_path, init) => {
        calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return { ok: true, status: 200, body: { text: "Runs per project: shop: no runs\nNo runs match." } };
      },
    };
    const listed = await callTool("list_runs", { project: "shop", status: "succeeded" }, context({ client }));
    expect(calls).toEqual([{ project: "shop", status: "succeeded" }]);
    expect(listed.text).toBe("Runs per project: shop: no runs\nNo runs match.");
  });

  it("route_preview passes the project through, for the server's link check", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client: ToolCallContext["client"] = {
      api: async () => ({}),
      apiResponse: async (_path, init) => {
        calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return { ok: true, status: 200, body: { text: "ranked" } };
      },
    };
    await callTool("route_preview", { role: "verifier", related_run: "r0", project: "shop" }, context({ client }));
    expect(calls).toEqual([{ role: "verifier", relatedRun: "r0", project: "shop" }]);
    const preview = availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "b", OMB_ROUTING_SPINE: "1" })).find((found) => found.name === "route_preview") as { inputSchema: { properties: Record<string, unknown> } } | undefined;
    expect(preview?.inputSchema.properties.project).toMatchObject({ type: "string" });
  });

  it("list_threads shows a delegated run's thread with its project, and other threads without one", async () => {
    const client: ToolCallContext["client"] = {
      api: async () => ({ threads: [
        { threadId: "t1", botName: "Worker", title: "Login", state: "idle", own: false, project: "project: shop (another project)" },
        { threadId: "t2", botName: "Me", title: "Notes", state: "idle", own: true },
      ] }),
      apiResponse: async () => ({ ok: true, status: 200, body: {} }),
    };
    const text = (await callTool("list_threads", {}, context({ client }))).text;
    expect(text).toContain("- #Login (on @Worker, idle) [thread id: t1] · project: shop (another project)");
    expect(text).toContain("- #Notes (yours, idle) [thread id: t2]\n".trimEnd());
    expect(text).not.toMatch(/#Notes.*project/);
  });

  it("check_delegation names a delegated run's project when it is done, queued or running", async () => {
    let body: Record<string, unknown> = {};
    const client: ToolCallContext["client"] = { api: async () => body, apiResponse: async () => ({ ok: true, status: 200, body: {} }) };
    const project = "project: shop (this thread's project)";
    body = { status: "done", toBotName: "Worker", result: "built", project };
    expect((await callTool("check_delegation", { task_id: "task-1" }, context({ client }))).text).toBe(`@Worker finished task task-1:\nIts ${project}.\nbuilt`);
    body = { status: "queued", toBotName: "Worker", project };
    expect((await callTool("check_delegation", { task_id: "task-1" }, context({ client }))).text).toContain(`Keep working and check again later.\nIts ${project}.`);
    body = { status: "running", toBotName: "Worker", elapsedMs: 1000, recentActivity: [], project };
    expect((await callTool("check_delegation", { task_id: "task-1" }, context({ client }))).text).toContain(`going on 1s now.\nIts ${project}.\nRecent activity:`);
    body = { status: "failed", toBotName: "Worker", result: "it broke", project };
    expect((await callTool("check_delegation", { task_id: "task-1" }, context({ client }))).text).toMatch(new RegExp(`ended without a reply .* failed: it broke\\.\nIts project: shop \\(this thread's project\\)\\.$`));
    body = { status: "done", toBotName: "Worker", result: "built" };
    expect((await callTool("check_delegation", { task_id: "task-1" }, context({ client }))).text).toBe("@Worker finished task task-1:\nbuilt");
  });

  it("list_runs and get_run carry the rule that a run is done work only in its own project, and list_runs takes a project filter", () => {
    const tools = availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "b", OMB_ROUTING_SPINE: "1" }));
    const rule = "A run is done work only in its own project. Before you say something is built, merged or reviewed, check that its run is in the project you were asked about. Elsewhere it is only a reference: delegate the work there.";
    for (const name of ["list_runs", "get_run"]) {
      const tool = tools.find((found) => found.name === name);
      expect(tool?.description, name).toContain(rule);
    }
    const listRuns = tools.find((found) => found.name === "list_runs") as { inputSchema: { properties: Record<string, unknown> } } | undefined;
    expect(listRuns?.inputSchema.properties.project).toEqual({ type: "string", description: "Only the runs in this project, by id or name." });
  });
});
