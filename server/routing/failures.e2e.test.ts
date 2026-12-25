// P1-16 acceptance, end to end: the failure-to-action table on the real
// harness with the routing spine on and fake engines. The worker accounts
// that fail are fake Claude instances switched by files (FAKE_CLAUDE_MODE_FILE,
// FAKE_CLAUDE_RATE_LIMIT_FILE), one per test so one test's limit never
// reaches another's.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_ACP, FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const SWITCHED = ["later", "soon", "safety"] as const;

let h: SpineHarness;
const modeFile = (account: string) => join(h.home, `${account}.mode`);
const limitFile = (account: string) => join(h.home, `${account}.limit`);
const errorFile = (account: string) => join(h.home, `${account}.error`);
/** The account's next turns fail on its usage limit, which resets at `resetsAt`. */
const hitLimit = (account: string, resetsAt: number) => {
  writeFileSync(modeFile(account), "usage-limit");
  writeFileSync(limitFile(account), JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: Math.ceil(resetsAt / 1000) }));
};
const brief = (goal: string) => ({ goal, scope_in: "the files named", scope_out: "everything else", files: ["src/a.ts"], done_check: "pnpm test passes" });
const runsOf = (botId: string) => h.query("SELECT * FROM runs WHERE bot_id = ? ORDER BY created_at, id", botId)
  .map((row) => ({ ...row, requested: JSON.parse(row.requested_json) }));
const idsIn = (text: string) => ({ threadId: /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "", runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "" });
const leadSaid = async (threadId: string, words: string) => (await h.messages(threadId)).some((message) => (message.text ?? message.tool?.name ?? "").includes(words));

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-failures-",
    seededInstances: 5,
    instances: (home) => ({
      opencode: { driver: "opencodeGo", displayName: "No-login fixture", environment: { FAKE_ACP_MODELS: "fixture/alpha-free,fixture/beta-free" }, config: { cli: FAKE_ACP } },
      ...Object.fromEntries(SWITCHED.map((account) => [account, {
        driver: "claudeAgent",
        displayName: `Switched fixture ${account}`,
        environment: {
          FAKE_CLAUDE_MODE_FILE: join(home, `${account}.mode`),
          FAKE_CLAUDE_RATE_LIMIT_FILE: join(home, `${account}.limit`),
          FAKE_CLAUDE_API_ERROR_FILE: join(home, `${account}.error`),
        },
        config: { cli: FAKE_CLAUDE },
      }])),
    }),
  });
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

/** A lead and a worker on the gated engine, and the lead's delegate of one
 * builder slice onto `account`, picked with a reason; the lead's turn ends. */
async function delegateTo(name: string, account: string) {
  const entries = (await h.pool()).entries;
  const gatedDefault = entries.find((entry: any) => entry.instanceId === "gated").model;
  const model = entries.find((entry: any) => entry.instanceId === account).model;
  const lead = await h.createBot(`Lead ${name}`, "gated", gatedDefault);
  const worker = await h.createBot(`Worker ${name}`, "gated", gatedDefault);
  await h.holdLead(lead, `Delegate the ${name} slice.`);
  const sent = await h.proxyCall(lead.threadId, "delegate", {
    bot_id: worker.id, role: "builder", title: `${name} slice`, brief: brief(`Build the ${name} slice.`), selection: { instance_id: account, model }, reason: "the test's account",
  });
  expect(sent.isError, sent.text).toBe(false);
  h.release(lead.threadId);
  return { lead, worker, gatedDefault, model, ...idsIn(sent.text) };
}

posixOnly("delegated run failures (P1-16)", () => {
  it("quota before progress, reset in 3 hours: a new run on another account; the bot's and the thread's models unchanged; one recovery row of scope run", async () => {
    hitLimit("later", Date.now() + 3 * 3_600_000);
    const { lead, worker, gatedDefault, model, threadId, runId } = await delegateTo("later", "later");

    await expect.poll(() => runsOf(worker.id).length, { timeout: 30_000 }).toBe(2);
    const [first, second] = runsOf(worker.id);
    expect(first).toMatchObject({ id: runId, status: "failed", failure_class: "quota", thread_id: threadId });
    expect(second).toMatchObject({ previous_run_id: runId, root_run_id: first.root_run_id, selection_source: "recovery", role_id: "builder" });
    expect(second.requested.instanceId).not.toBe("later");
    expect(second.thread_id).not.toBe(threadId);
    // The account is limited until the reported reset.
    expect(h.query("SELECT limited, limited_until FROM quota_state WHERE account = 'later' AND window = 'limit'")[0]).toMatchObject({ limited: 1 });

    // Nothing outside the run moved: the worker's default and the first thread's model.
    expect((await h.botState(worker.id)).modelSelection).toMatchObject({ instanceId: "gated", model: gatedDefault });
    expect((await h.taskOf(worker.id, threadId))?.modelSelection).toMatchObject({ instanceId: "later", model });
    expect((await h.taskOf(worker.id, second.thread_id))?.modelSelection).toMatchObject({ instanceId: second.requested.instanceId, model: second.requested.model });
    const changes = h.query("SELECT scope, scope_id, source, run_id FROM model_changes WHERE run_id = ? OR scope_id = ?", second.id, first.root_run_id);
    expect(changes).toEqual([{ scope: "run", scope_id: first.root_run_id, source: "recovery", run_id: second.id }]);
    // The one change of the worker's own is the default the fixture gave it when it was created.
    expect(h.query("SELECT scope, scope_id, source, run_id FROM model_changes WHERE scope IN ('bot', 'thread') AND scope_id LIKE ?", `${worker.id}%`))
      .toEqual([{ scope: "bot", scope_id: worker.id, source: "person", run_id: null }]);

    // The lead hears once, when the new run ends.
    expect(await leadSaid(lead.threadId, "Delegated run failed")).toBe(false);
    h.release(second.thread_id);
    await expect.poll(() => runsOf(worker.id)[1]?.status, { timeout: 30_000 }).toBe("succeeded");
    await expect.poll(() => leadSaid(lead.threadId, `replaces run ${runId}`), { timeout: 20_000 }).toBe(true);
  }, 120_000);

  it("quota with the reset minutes away: the run waits, holds no slot, and resumes on its own selection once the window resets", async () => {
    hitLimit("soon", Date.now() + 8_000);
    const { lead, worker, threadId, runId } = await delegateTo("soon", "soon");

    await expect.poll(() => runsOf(worker.id)[0]?.status, { timeout: 30_000 }).toBe("waiting");
    expect(runsOf(worker.id)[0]).toMatchObject({ wait_kind: "quota" });
    expect((await h.taskOf(worker.id, threadId))?.busy).toBeFalsy();
    expect(h.query("SELECT count(*) AS n FROM quota_reservations WHERE run_id = ? AND released_at IS NULL", runId)[0].n).toBe(0);
    // The account's window reopens.
    writeFileSync(modeFile("soon"), "happy");

    await expect.poll(() => runsOf(worker.id)[0]?.status, { timeout: 30_000 }).toBe("succeeded");
    expect(runsOf(worker.id)).toHaveLength(1);
    expect(h.query("SELECT to_status FROM run_transitions WHERE run_id = ? ORDER BY id", runId).map((row) => row.to_status))
      .toEqual(["queued", "running", "waiting", "running", "succeeded"]);
    expect((await h.messages(threadId)).some((message) => (message.text ?? "").includes(`Run ${runId} resumes`))).toBe(true);
    await expect.poll(() => leadSaid(lead.threadId, `Delegated run finished [run id: ${runId}]`), { timeout: 20_000 }).toBe(true);
  }, 120_000);

  it("provider safety: no new run; the lead receives the failure", async () => {
    writeFileSync(modeFile("safety"), "api-error");
    writeFileSync(errorFile("safety"), "This request was blocked by our safety systems.");
    const { lead, worker, runId } = await delegateTo("safety", "safety");

    await expect.poll(() => runsOf(worker.id)[0]?.status, { timeout: 30_000 }).toBe("failed");
    expect(runsOf(worker.id)).toHaveLength(1);
    expect(runsOf(worker.id)[0]).toMatchObject({ id: runId, failure_class: "provider_safety" });
    await expect.poll(() => leadSaid(lead.threadId, "Delegated run failed (provider_safety)"), { timeout: 20_000 }).toBe(true);
  }, 90_000);
});
