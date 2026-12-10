// The client's request types in shared/api (UI-02) stay within what the
// server's parsers accept. Type-level checks run under `pnpm typecheck`
// (tsconfig.server.json includes this file); the runtime ones feed sample
// requests through the same parsers the routes use.
import { describe, expect, it } from "vitest";

import type { ConfigPatchRequest } from "../shared/api/config.ts";
import { parseConfigPatch, type ConfigPatch } from "./config.ts";

describe("PUT and PATCH /api/config", () => {
  it("accept every section the client may send, by type", () => {
    // Compiles only while every request the client can build is a ConfigPatch.
    // expectedBrowserProfiles is read from the raw body, not the patch.
    const accepted = (sent: Omit<ConfigPatchRequest, "expectedBrowserProfiles">): ConfigPatch => sent;
    expect(accepted({ language: "" })).toEqual({ language: "" });
  });

  it("accept every new-bot default the New bot dialog can save (QW-10)", () => {
    // Auto-accept edits is a real level (shared/approval-mode.ts); a bot's own
    // PATCH takes it, so its saved default does too. Every mascot body id.
    for (const approvalMode of ["ask", "edits", "auto", "full", "custom"] as const) {
      const sent: ConfigPatchRequest = { newBotDefaults: { profile: { approvalMode, mascotBody: "blob" }, memory: {}, skills: [], routines: [] } };
      expect(parseConfigPatch(JSON.parse(JSON.stringify(sent))).newBotDefaults?.profile.approvalMode).toBe(approvalMode);
    }
  });

  it("parse a request that uses many sections at once", () => {
    const sent: ConfigPatchRequest = {
      signIn: { admins: ["owner@example.test"], members: [] },
      budgets: { monthlyUsd: 50, warnAtPercent: 80 },
      profile: { name: "Desk", aboutMe: "" },
      threads: { maxConcurrentPerBot: 2, eventLogMaxBytes: null },
      newBots: { effort: null },
      features: { showToolCalls: true },
      onboarding: { hintsSeen: ["a"] },
      tts: { provider: "system" },
      rooms: { turnTimeoutMinutes: 30 },
    };
    expect(() => parseConfigPatch(JSON.parse(JSON.stringify(sent)))).not.toThrow();
  });
});
