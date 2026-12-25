// E2e fixtures run with features.enforcementAutoCheck off, so no permission
// check turn lands on a fake engine while a test drives it. A fixture whose
// writer roles need an engine runs the real check on it ("Check again",
// model facts rule 5) and gets each verdict back.
import type { EnforcementResult } from "../../shared/routing.ts";

/** Run the permission check on each instance in turn; by id, "pass", or the
 * verdict and the check's own account of it. */
export async function runEnforcementChecks(base: string, instanceIds: readonly string[]): Promise<Record<string, string | null>> {
  const verdicts: Record<string, string | null> = {};
  for (const instanceId of instanceIds) {
    const response = await fetch(`${base}/api/routing/enforcement/${encodeURIComponent(instanceId)}/check`, { method: "POST" });
    const body = await response.json() as { engine?: { probe: { result: EnforcementResult; detail?: string | null } | null }; error?: string };
    if (response.status !== 200) throw new Error(`the permission check of ${instanceId} did not run (${response.status}): ${body.error ?? ""}`);
    const probe = body.engine?.probe;
    verdicts[instanceId] = !probe ? null : probe.result === "pass" ? "pass" : `${probe.result}: ${probe.detail ?? "no detail"}`;
  }
  return verdicts;
}
