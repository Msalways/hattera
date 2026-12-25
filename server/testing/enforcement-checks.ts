// E2e fixtures run with features.enforcementAutoCheck off, so no permission
// check turn lands on a fake engine while a test drives it. A fixture whose
// writer roles need an engine runs the real check on it ("Check again",
// model facts rule 5) and gets each verdict back.
import type { EnforcementResult } from "../../shared/routing.ts";

/** Run the permission check on each instance in turn; their verdicts by id.
 * `details` receives each check's own account of its verdict. */
export async function runEnforcementChecks(base: string, instanceIds: readonly string[], details: Record<string, string> = {}): Promise<Record<string, EnforcementResult | null>> {
  const verdicts: Record<string, EnforcementResult | null> = {};
  for (const instanceId of instanceIds) {
    const response = await fetch(`${base}/api/routing/enforcement/${encodeURIComponent(instanceId)}/check`, { method: "POST" });
    const body = await response.json() as { engine?: { probe: { result: EnforcementResult; detail?: string } | null }; error?: string };
    if (response.status !== 200) throw new Error(`the permission check of ${instanceId} did not run (${response.status}): ${body.error ?? ""}`);
    verdicts[instanceId] = body.engine?.probe?.result ?? null;
    details[instanceId] = body.engine?.probe?.detail ?? "";
  }
  return verdicts;
}
