import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";

// server/testing/obstruct-attachments.mjs puts a file where the attachments
// folder goes, only in the launcher's disposable home and before the server's
// own code loads. The real child still boots normally and handles real HTTP
// requests, and child_process is not mocked, so the guard on server starts
// (server/testing/server-start-guard.ts) covers this file like any other.
it("starts despite attachment cleanup failure and initializes quota after the directory is repaired", async () => {
  const session = await launchVerificationServer({ ...process.env, OMB_TEST_OBSTRUCT_ATTACHMENTS: "1" });
  try {
    await expect(runControlOmb(["doctor", "--url", session.info.url])).resolves.toMatchObject({ ok: true });
    expect(readFileSync(session.info.logPath, "utf8")).toContain("attachments: startup partial cleanup failed:");
    const upload = () => fetch(`${session.info.url}/api/files?name=fixture.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    const blocked = await upload();
    expect(blocked.status).toBe(500);
    await blocked.text();

    unlinkSync(join(session.info.dataDir, "attachments"));
    const recovered = await upload();
    expect(recovered.status).toBe(201);
    const saved = await recovered.json() as { path: string; bytes: number };
    expect(saved.path.startsWith(join(session.info.dataDir, "attachments"))).toBe(true);
    expect(saved.bytes).toBe(5);
    expect(readFileSync(saved.path, "utf8")).toBe("hello");
  } finally {
    await session.close();
  }
  expect(existsSync(session.info.dataDir)).toBe(false);
}, 30_000);
