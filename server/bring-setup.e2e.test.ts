// Bring your setup on a running Hattera server: a home folder with the files
// of three tools is looked at, kept, seen by a bot, and taken back.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-hattera.ts";
import type { SetupFoundView, SetupKeepResult, SetupState } from "../shared/bring-setup.ts";

const FILES: Record<string, string> = {
  ".claude/CLAUDE.md": "- Answer in short sentences.", ".claude/skills/report/SKILL.md": "---\nname: report\ndescription: Makes the weekly report\n---\nRun `make.sh`.", ".claude/skills/report/make.sh": "echo report\n",
  ".codex/AGENTS.md": "- Answer in short sentences.\n- Use metric units.", ".gemini/GEMINI.md": "- Write dates as 3 May 2027.",
};

describe("bringing a setup in on a running server", () => {
  it("keeps what three tools have, shows it to a bot, and takes it back", async () => {
    const fixture = await launchVerificationServer();
    // The server's home folder is its own temporary one.
    const home = fixture.info.dataDir;
    for (const [path, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), text);
    }
    const call = async <T>(path: string, body?: unknown): Promise<T> => {
      const response = await fetch(`${fixture.info.url}/api/${path}`, {
        method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      expect(response.status, `${path}: ${text}`).toBe(200);
      return JSON.parse(text) as T;
    };
    try {
      type Config = { profile: { aboutMe: string }; features: { skillsLibrary?: boolean } };
      const aboutMe = (await call<Config>("config")).profile.aboutMe;
      const seen = await call<SetupFoundView>("bring-setup/look", { projects: [] });
      expect(seen.plan.rules.map((rule) => rule.text)).toEqual(["Answer in short sentences.", "Use metric units.", "Write dates as 3 May 2027."]);
      expect(seen.plan.leftOut.map((entry) => entry.reason)).toEqual(["repeat"]);
      const kept = await call<SetupKeepResult>("bring-setup/keep", { projects: [], accepted: [...seen.plan.rules, ...seen.plan.skills].map((entry) => entry.id), answers: {} });
      expect(kept).toMatchObject({ rules: 3, skills: 1, failed: [], changed: 0 });
      const config = await call<Config>("config");
      expect(config.profile.aboutMe).toContain("Use metric units.");
      expect(config.features.skillsLibrary).toBe(true);
      const { bots } = await call<{ bots: { id: string }[] }>("bots");
      expect((await call<{ skills: { name: string; enabled: boolean }[] }>(`bots/${bots[0]!.id}/skills`)).skills).toContainEqual(expect.objectContaining({ name: "report", enabled: true }));

      expect(await call(`bring-setup/imports/${kept.importId}/undo`, {})).toEqual({ removed: 4, stayed: [] });
      expect((await call<Config>("config")).profile.aboutMe).toBe(aboutMe);
      expect((await call<SetupState>("bring-setup")).imports).toEqual([]);
      for (const [path, text] of Object.entries(FILES)) expect(readFileSync(join(home, path), "utf8")).toBe(text);
    } finally {
      await fixture.close();
    }
  });
});
