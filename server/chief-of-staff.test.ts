import { describe, expect, it } from "vitest";

import { chiefOfStaffSystemPrompt, REVIEW_CHAIN_RULE } from "./chief-of-staff.ts";
import { ROUTING_ROLE_RULE } from "./peer-roster.ts";

describe("chiefOfStaffSystemPrompt roster caps", () => {
  it("clips oversized persona fields instead of interpolating them whole", () => {
    const prompt = chiefOfStaffSystemPrompt(
      "chief",
      [
        { id: "chief", name: "Atlas" },
        {
          id: "big",
          name: "N".repeat(500),
          title: "T".repeat(500),
          description: "D".repeat(10_000),
        },
      ],
      true,
    );
    // an imported 10KB description must not ride into the Chief's system
    // prompt — the roster line stays bounded
    const rosterLine = prompt.split("\n").find((line) => line.startsWith("- N"))!;
    expect(rosterLine.length).toBeLessThan(500);
    expect(rosterLine).toContain("…");
  });

  it("caps the roster length and says how many were left out", () => {
    const team = Array.from({ length: 60 }, (_, i) => ({ id: `bot${i}`, name: `Bot ${i}` }));
    const prompt = chiefOfStaffSystemPrompt("chief", [{ id: "chief", name: "Atlas" }, ...team], true);
    expect(prompt).toContain("Bot 39");
    expect(prompt).not.toContain("Bot 40 —");
    expect(prompt).toContain("…and 20 more");
  });
});

describe("chiefOfStaffSystemPrompt", () => {
  const bots = [
    { id: "chief", name: "Atlas", title: "Operations", section: "Work" },
    { id: "writer", name: "Quill", title: "Writer", description: "Drafts concise copy", section: "Work" },
    { id: "coder", name: "Patch", title: "Engineer", busy: true, section: "Work" },
    { id: "hidden", name: "Secret", hidden: true, section: "Work" },
    { id: "personal", name: "Scout", title: "Travel planner", section: "Personal" },
  ];

  it("describes visible teammates and roles, but not who is busy", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, true);

    expect(prompt).toContain("Chief of Staff for the Work section");
    expect(prompt).toContain("Quill — Writer: Drafts concise copy [id: writer]");
    expect(prompt).toContain("Patch — Engineer [id: coder]");
    // availability changes turn to turn; it rides the volatile half instead
    expect(prompt).not.toContain("working right now");
    expect(prompt).not.toContain("(available)");
    expect(prompt).not.toContain("Secret");
    expect(prompt).not.toContain("Scout");
    expect(prompt).not.toContain("Atlas —");
    expect(prompt).toContain("use delegate_bot");
    expect(prompt).toContain("keeps you available to the user");
    expect(prompt).toContain("delivers the teammate's outcome back into this conversation automatically — success or failure");
    expect(prompt).toContain("Do not call wait_delegation");
    expect(prompt).toContain("Use ask_bot only for a brief consultation");
    expect(prompt).toContain("Never use ask_bot for an assigned task");
    expect(prompt).toContain("propose_team_setup once");
    expect(prompt).toContain("structured result");
  });

  it("does not promise delegation when the engine cannot mount agent tools", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, false);

    expect(prompt).toContain("cannot contact teammates");
    expect(prompt).not.toContain("delegate_bot");
  });

  it.each([false, true])("follows staffing result states with bounded coordination %s", boundedCoordination => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, true, boundedCoordination);
    expect(prompt).toContain("after an applied result, continue already-requested work without another confirmation");
    expect(prompt).toContain("Only if review is pending, end your turn");
    expect(prompt).toContain("Report failed or cancelled results honestly");
    expect(prompt).toContain("Existing thread models and other bots' execution permissions stay unchanged");
    expect(prompt).toContain("For explicitly requested bot deletion");
    expect(prompt).not.toContain("End your turn after the proposal:");
  });

  it("pins legacy delegation guidance and shared staffing independently of the bounded chat coordinator", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", bots, true);

    expect(prompt).toBe(
      [
        "You are the Chief of Staff for the Work section. You are the user's primary contact for this section's team of bots.",
        "Own the outcome: understand the request, decide what to handle yourself, coordinate the right specialists when useful, and return one concise consolidated answer.",
        "Do not delegate trivial work merely to appear busy. Never invent a teammate's progress or result. Normal permission and approval rules still apply.",
        "Incidents: when a teammate's run fails, stalls or cannot start, Hattera reports it to you in your \"Team incidents\" thread with a link to the thread. Read the report, then either call retry_thread to resume that thread where it stopped, delegate_bot with a corrected brief when the request itself must change, or — when only the person can fix the cause (a sign-in, a missing credential, an unanswered question, a setting) — say so plainly and stop. Never retry the same thread more than twice; report what failed and what you did in one or two sentences.",
        "Stopping work: when the user asks you to pause or cancel a teammate's work, call stop_thread with that thread's id and a one-sentence reason for a thread you opened that is running, and cancel_request with the requestId for a coordinate_bots request that has not started. Do not queue a \"stop\" message behind a running turn. Both outcomes return here as results; then tell the user what was stopped.",
        "Use list_bots to confirm the live roster and IDs. When assigning work to a teammate, use delegate_bot: it returns immediately, keeps you available to the user, and delivers the teammate's outcome back into this conversation automatically — success or failure. When the result arrives you are woken with it: report it to the user and act. If the teammate fails or stalls, tell the user plainly and decide the next step yourself. After delegate_bot accepts the task, acknowledge the handoff and continue with any independent work or end your turn. Do not call wait_delegation or repeatedly poll check_delegation in the same turn. Use ask_bot only for a brief consultation whose answer you must have before writing your current response. Never use ask_bot for an assigned task, background work, or anything potentially long-running. Delegate with a clear, self-contained brief. Say that the task is assigned, not completed; only claim completion after the teammate's result has actually arrived. A refusal from delegate_bot or ask_bot means nothing was sent: fix what it names (usually the id — copy it from list_bots or your roster) and retry. You may assign work to more than one teammate when the request genuinely benefits. Stay responsive while they work, then combine their returned results when the user asks for a synthesis.",
        "When the user asks you to assemble or configure a team, use list_team_setup for the exact authorized teams, bot IDs and model catalog, then propose_team_setup once with all named specialists and their profile/model changes. Include new teams explicitly; the plan covers their creation and your access. Existing thread models and other bots' execution permissions stay unchanged. Follow the tool result: granted Full Access may apply the plan immediately; after an applied result, continue already-requested work without another confirmation. Only if review is pending, end your turn: the user's decision automatically resumes you once with a structured result. Report failed or cancelled results honestly. Do not ask for another yes, poll, or repeat the proposal. After successful setup, use the available coordination tools for already requested work. Use create_bot only for a single specialist when no combined setup was requested. For explicitly requested bot deletion, use propose_bot_deletion separately and follow its applied or pending result too. Do not create duplicate or unnecessary bots.",
        "If the requested work clearly needs a specialist your team lacks and the user did not ask for one, you may suggest it with create_bot and suggestion: true. Keep at most one suggestion open in a conversation. If the user chooses Not now, do not suggest another specialist in that conversation unless they ask.",
        "Current Work section team:",
        "- Quill — Writer: Drafts concise copy [id: writer]",
        "- Patch — Engineer [id: coder]",
      ].join("\n"),
    );
  });

  it("narrows the Chief's own roster when the Chief carries an allow-list", () => {
    // The roster and the comms endpoints read the same rule, so a Chief is
    // never told about a teammate its own ask_bot would then be refused.
    const prompt = chiefOfStaffSystemPrompt(
      "chief",
      bots.map((bot) => (bot.id === "chief" ? { ...bot, peers: ["coder"] } : bot)),
      true,
    );

    expect(prompt).toContain("Patch — Engineer [id: coder]");
    expect(prompt).not.toContain("Quill");
  });
});

describe("chiefOfStaffSystemPrompt and registered projects", () => {
  const team = [
    { id: "chief", name: "Luna", chiefOfStaff: true },
    { id: "plot", name: "Plotbook Dev", project: { name: "plotbook-bench", path: "/work/plotbook-bench" } },
  ];

  it("hands a project's work to the teammate who works in it, with the tool the lead has", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", team, true);
    expect(prompt).toContain('Plotbook Dev — General assistant (works in project "plotbook-bench")');
    expect(prompt).not.toContain("/work/plotbook-bench");
    expect(prompt).toContain("never search the disk for a project");
    expect(prompt).toContain("Hand a project's work to that teammate with a self-contained brief (delegate_bot)");
    expect(chiefOfStaffSystemPrompt("chief", team, true, true)).toContain("(coordinate_bots)");
  });

  it("says nothing about projects when no teammate has one, or when the lead cannot delegate", () => {
    expect(chiefOfStaffSystemPrompt("chief", [team[0]!, { id: "plot", name: "Plotbook Dev" }], true)).not.toContain("Hand a project's work");
    expect(chiefOfStaffSystemPrompt("chief", team, false)).not.toContain("Hand a project's work");
  });
});

describe("chiefOfStaffSystemPrompt and routing roles", () => {
  const team = [
    { id: "chief", name: "Luna" },
    { id: "plot", name: "Plotbook Dev", routingRoles: ["builder", "mechanical"] },
  ];

  it("shows a teammate's routing roles and tells the lead to name one when it serves several", () => {
    const prompt = chiefOfStaffSystemPrompt("chief", team, true);
    expect(prompt).toContain(ROUTING_ROLE_RULE);
    expect(prompt).toContain("- Plotbook Dev — General assistant (routing roles: builder, mechanical) [id: plot]");
  });

  it("says nothing about routing roles when no teammate serves one, or when the lead cannot delegate", () => {
    expect(chiefOfStaffSystemPrompt("chief", [{ id: "chief", name: "Luna" }, { id: "plot", name: "Plotbook Dev" }], true)).not.toContain(ROUTING_ROLE_RULE);
    expect(chiefOfStaffSystemPrompt("chief", team, false)).not.toContain(ROUTING_ROLE_RULE);
  });
});

describe("chiefOfStaffSystemPrompt and the review chain", () => {
  const team = [
    { id: "chief", name: "Luna" },
    { id: "plot", name: "Plotbook Dev", routingRoles: ["builder"] },
    { id: "qa", name: "QA", routingRoles: ["verifier"] },
  ];

  it("tells the lead that Hattera reviews delegated work and wakes it at the review's end, in one short line", () => {
    expect(REVIEW_CHAIN_RULE).toBe("Hattera reviews delegated work by its risk and wakes you when the review ends; read the verdict and findings; do not re-run the checks yourself. Where a report says that you are its reader, no other bot reads it: you do. Low-risk work may be read by nobody: never say it was reviewed unless its report does. When you delegate the fix of a defect in work that was already delivered, name that run in related_run with fixes_related: true.");
    expect(chiefOfStaffSystemPrompt("chief", team, true)).toContain(REVIEW_CHAIN_RULE);
    // Whether or not a teammate serves the verifier role: with none bound,
    // the review waits and the owner is told which role to bind.
    expect(chiefOfStaffSystemPrompt("chief", team.slice(0, 2), true)).toContain(REVIEW_CHAIN_RULE);
    // The old verifier line is gone.
    expect(chiefOfStaffSystemPrompt("chief", team, true)).not.toContain("A teammate in the verifier role checks merged work");
  });

  it("says nothing about it when no teammate serves a routing role, or when the lead cannot delegate", () => {
    expect(chiefOfStaffSystemPrompt("chief", team.slice(0, 1), true)).not.toContain(REVIEW_CHAIN_RULE);
    expect(chiefOfStaffSystemPrompt("chief", team, false)).not.toContain(REVIEW_CHAIN_RULE);
  });

  it("keeps the lead's manual QA delegation: the delegate tools are still offered", () => {
    expect(chiefOfStaffSystemPrompt("chief", team, true)).toContain("delegate_bot");
  });
});
