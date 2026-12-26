// Model facts rule 3, end to end on fake engines: a model whose run failed
// on sign-in is blocked; after the owner fixes the key, Hattera's sign-in
// check (POST /api/routing/pool/auth-check, or the automatic check when the
// engine's credentials change) unblocks it, and the router takes it again.
// While it is blocked, Needs you tells the owner (a setup item), and the
// item leaves once a check gets through.
//
// The keyed fixture is a fake Claude account that stays signed in while its
// key does not cover the models listed in a file (FAKE_CLAUDE_REFUSED_MODELS_FILE):
// a turn on one is refused the way the CLI relays an API key refusal.
// Emptying the file is the owner fixing the key.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { candidateId } from "./lead-routing.ts";
import type { AuthCheckResponse, PoolEntry, PoolResponse } from "../../shared/routing.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

const brief = (goal: string) => ({ goal, scope_in: "the files named", scope_out: "everything else", files: ["src/a.ts"], done_check: "pnpm test passes" });
const idsIn = (text: string) => ({ runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "" });

posixOnly("sign-in checks unblock a model whose key was fixed (model facts, rule 3)", () => {
  let h: SpineHarness;
  let refusedFile = "";
  let authFile = "";
  let model = "";
  let gated = "";

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-auth-check-",
      seededInstances: 2,
      // Automatic sign-in checks on: the second test needs them, and
      // nothing in the first changes the engine's credentials.
      features: { authAutoCheck: true },
      instances: (home) => {
        refusedFile = join(home, "keyed-refused");
        authFile = join(home, "keyed-auth");
        writeFileSync(authFile, "in");
        return {
          keyed: { driver: "claudeAgent", displayName: "Keyed fixture", config: { cli: FAKE_CLAUDE },
            environment: { FAKE_CLAUDE_REFUSED_MODELS_FILE: refusedFile, FAKE_CLAUDE_AUTH_FILE: authFile } },
        };
      },
    });
    const entries = (await h.pool() as PoolResponse).entries;
    model = entries.find((entry) => entry.instanceId === "keyed" && entry.status === "in_pool")!.model;
    gated = entries.find((entry) => entry.instanceId === "gated")!.model;
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  const entryOf = async (): Promise<PoolEntry> => ((await h.pool()) as PoolResponse).entries.find((entry) => entry.instanceId === "keyed" && entry.model === model && entry.variant === "")!;
  const checkNow = async () => h.api("POST", "/api/routing/pool/auth-check", { instanceId: "keyed", model, variant: "" }) as Promise<{ status: number; body: AuthCheckResponse & { error?: string } }>;
  const runOf = (runId: string) => h.query("SELECT status, failure_class FROM runs WHERE id = ?", runId)[0] as { status: string; failure_class: string | null } | undefined;
  /** A lead on the gated fixture, its turn held: it reads route_preview for
   * a reader role, then delegates to the keyed model by an explicit pick. */
  const delegateToKeyed = async (name: string) => {
    const lead = await h.createBot(`Lead ${name}`, "gated", gated);
    // Its own chat pinned to the gated fixture: the router would otherwise
    // pick that chat's model among every candidate, the keyed model too.
    const task = await h.taskOf(lead.id, lead.threadId);
    if (task?.modelRouting === "pending") {
      const pinned = await h.api("PATCH", `/api/bots/${lead.id}/tasks/${lead.threadId}`, { modelSelection: { instanceId: "gated", model: gated } });
      expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    }
    const worker = await h.createBot(`Worker ${name}`, "gated", gated);
    await h.holdLead(lead, "Send this to the keyed account.");
    const preview = await h.proxyCall(lead.threadId, "route_preview", { candidates: true, role: "designer" });
    expect(preview.isError, preview.text).toBe(false);
    const sent = await h.proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: name, brief: brief("Do it."), selection: { instance_id: "keyed", model } });
    h.release(lead.threadId);
    return { preview: preview.text, sent };
  };
  const keyedCandidate = () => candidateId({ instanceId: "keyed", model, variant: "" });
  const signInNotices = async () => ((await h.api("GET", "/api/needs-you")).body.items as Array<{ kind: string; subject?: { instanceId: string; model?: string }; link: string }>)
    .filter((item) => item.kind === "sign_in_blocked" && item.subject?.instanceId === "keyed" && item.subject.model === model);

  it("blocks the model a run failed to sign in on; a check still refused keeps it blocked; once the key is fixed the check clears it and the router takes it again", async () => {
    expect((await entryOf()).auth?.value).not.toBe("missing");

    // The key does not cover the model: a run on it fails on sign-in.
    writeFileSync(refusedFile, model);
    const failing = (await delegateToKeyed("refused")).sent;
    expect(failing.isError, failing.text).toBe(false);
    const { runId } = idsIn(failing.text);
    await expect.poll(() => runOf(runId)?.status, { timeout: 30_000 }).toBe("failed");
    expect(runOf(runId)?.failure_class).toBe("auth");

    // Blocked: the pool says when, the router leaves it out, and an
    // explicit pick is refused.
    const blocked = await entryOf();
    expect(blocked.auth).toEqual({ value: "missing", source: "observed" });
    expect(blocked.authEvidence).toMatchObject({ refusedAt: expect.any(Number), lastCheck: null, checking: false });
    const notices = await signInNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.link).toBe(`/?settings=routing#${encodeURIComponent(`routing-pool-keyed/${model}`)}`);
    const refusedPick = await delegateToKeyed("still blocked");
    expect(refusedPick.preview).not.toContain(keyedCandidate());
    expect(refusedPick.preview).toMatch(/Excluded: .*\bneeds-auth\b/);
    expect(refusedPick.sent.isError).toBe(true);
    expect(refusedPick.sent.text).toContain("needs a key or sign-in");

    // Checked before the key is fixed: a fresh refusal, still blocked.
    const stillRefused = await checkNow();
    expect(stillRefused.status, JSON.stringify(stillRefused.body)).toBe(200);
    expect(stillRefused.body.check).toMatchObject({ outcome: "refused", automatic: false });
    expect(stillRefused.body.check.detail).toContain("Invalid API key");
    expect(stillRefused.body.pool.entries.find((entry) => entry.instanceId === "keyed" && entry.model === model && entry.variant === "")?.auth)
      .toEqual({ value: "missing", source: "probed" });

    // The owner fixes the key; the check gets through and clears the block.
    writeFileSync(refusedFile, "");
    const cleared = await checkNow();
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.check).toMatchObject({ outcome: "signed-in", automatic: false });
    const after = await entryOf();
    expect(after.auth?.value).not.toBe("missing");
    expect(after.authEvidence).toMatchObject({ refusedAt: null, lastCheck: { outcome: "signed-in", automatic: false }, checking: false });
    expect(await signInNotices()).toEqual([]);

    // The router takes it again: route_preview lists it, and the explicit
    // pick is accepted and runs.
    const admitted = await delegateToKeyed("admitted");
    expect(admitted.preview).toContain(keyedCandidate());
    expect(admitted.preview).not.toContain("needs-auth");
    expect(admitted.sent.isError, admitted.sent.text).toBe(false);
    const next = idsIn(admitted.sent.text).runId;
    await expect.poll(() => runOf(next)?.status, { timeout: 30_000 }).toBe("succeeded");
  }, 180_000);

  it("checks a blocked model by itself when the engine signs in again, and the block clears", async () => {
    // Blocked again: the key stops covering the model.
    writeFileSync(refusedFile, model);
    expect((await checkNow()).body.check.outcome).toBe("refused");
    expect((await entryOf()).auth?.value).toBe("missing");

    // The owner fixes the key and signs the account in again.
    writeFileSync(refusedFile, "");
    const state = async () => (await h.api("GET", "/api/routing/engines")).body.engines.find((engine: any) => engine.instanceId === "keyed")?.state;
    writeFileSync(authFile, "out");
    await expect.poll(state, { timeout: 20_000 }).toBe("signed-out");
    writeFileSync(authFile, "in");
    await expect.poll(state, { timeout: 20_000 }).toBe("ready");

    // Nobody asked: the automatic check ran and the block cleared.
    await expect.poll(async () => (await entryOf()).authEvidence?.lastCheck, { timeout: 30_000 }).toMatchObject({ outcome: "signed-in", automatic: true });
    expect((await entryOf()).auth?.value).not.toBe("missing");
  }, 120_000);

  it("refuses a model nobody lists and a malformed request", async () => {
    expect((await h.api("POST", "/api/routing/pool/auth-check", { instanceId: "keyed", model: "no-such-model" })).status).toBe(404);
    expect((await h.api("POST", "/api/routing/pool/auth-check", { instanceId: "keyed" })).status).toBe(400);
  });
});
