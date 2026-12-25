// The opt-in live routing eval's own config (S1): the only way
// evals/live/cross-provider-routing.live.ts is loaded. Its file name matches
// no other config's include, so `pnpm test`, CI and `pnpm eval` never run
// it. Run: HATTERA_LIVE_ROUTING=1 pnpm eval:live-routing
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { ignoreRefusals, serverStartRefusals } from "../../scripts/testing/server-start-refusals.ts";

export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  plugins: [serverStartRefusals()],
  test: {
    environment: "node",
    include: ["evals/live/cross-provider-routing.live.ts"],
    // The shared setup gives every test a throwaway HOME; the owner's real
    // one is read here, in the main process, for the signed-in engines only.
    env: { HATTERA_LIVE_REAL_HOME: homedir() },
    setupFiles: ["server/testing/setup.ts"],
    // Refused server starts are skipped and counted, as in the root config.
    runner: "./scripts/testing/ci-retry-runner.ts",
    onUnhandledError: ignoreRefusals,
    fileParallelism: false,
    testTimeout: 900_000,
    hookTimeout: 600_000,
  },
});
