// Explicit --import in isolated fixtures only: the verification launcher adds
// it when OMB_TEST_STALL_CLOCK=1 reaches it. The stall watchdog's window (its
// production twenty minutes of silence) elapses for every turn that is silent
// at that moment once the fixture writes <data dir>/stall-turns, and the
// watchdog sweeps every 50 ms instead of every minute, so a test can follow a
// stalled turn through its real course. A turn that speaks afterwards counts
// from then, as it would in production. It changes no authorization or
// dispatch decision.
import { registerHooks } from 'node:module';
import { join } from 'node:path';
const dataDir = process.env.OMB_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.OMB_TEST_STALL_CLOCK !== '1') {
  throw new Error('The stall clock requires an explicitly isolated fixture');
}
const marker = join(dataDir, 'stall-turns');
// The watchdog lives in the harness module, not the boot entry (server/index.ts only boots).
const server = new URL('../runtime.ts', import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== server) return result;
    const source = String(result.source);
    // The watchdog's own two options, side by side: its period and its clock.
    // Both are replaced together; an option added beside either would win or
    // lose by its place in the object.
    const anchor = /checkMs: 60_000,\s+now: \(\) => awakeClock\.now\(\),/g;
    if (source.match(anchor)?.length !== 1) throw new Error('Stall watchdog clock seam changed');
    return { ...result, source: `import { existsSync as stallMarkerExists } from 'node:fs';\n` + source.replace(anchor,
      () => `checkMs: 50, now: () => awakeClock.now() + (stallMarkerExists(${JSON.stringify(marker)}) ? TURN_STALL_MS : 0),`) };
  },
});
