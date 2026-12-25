import { ERROR_RESTART_EXIT_CODE, errorPauses } from "../shared/restart-rule.mjs";

// The desktop owns one child, including while its health probe is pending.
// Startup port selection stays with the caller; runtime recovery retries the
// established port so existing renderer and Companion connections can recover.
export function createServerSupervisor({
  restart,
  stop,
  onReady,
  onUnavailable,
  onExhausted,
  log = () => {},
  retryDelaysMs = [1_000, 2_000, 4_000],
  stableUptimeMs = 60_000,
  now = () => performance.now(),
}) {
  let current = null;
  let readySince = null;
  let stopped = false;
  let attempts = 0;
  let timer = null;
  let shutdownPromise = null;
  let lastExitCode = null;
  let pauseMs = 0;
  const pauses = errorPauses();

  const isCurrent = (proc) => !stopped && current === proc;

  function ready(proc) {
    if (!isCurrent(proc)) return false;
    readySince = now();
    onReady(proc);
    return true;
  }

  function schedule() {
    if (stopped) return;
    if (attempts === retryDelaysMs.length) {
      onExhausted({ lastExitCode });
      return;
    }
    // Whichever is longer: the budget above starts again after a stable run,
    // and a server that fails every few minutes would come straight back.
    const delay = Math.max(retryDelaysMs[attempts++], pauseMs);
    pauseMs = 0;
    log(`server recovery attempt ${attempts}/${retryDelaysMs.length} in ${delay}ms`);
    timer = setTimeout(async () => {
      timer = null;
      let result;
      try {
        result = await restart();
      } catch (error) {
        log(`server recovery failed: ${error?.message ?? error}`);
        // A thrown start with a still-owned child is not permission to fork
        // a sibling. The caller must reap failed probes before returning.
        result = { abort: current !== null };
      }
      if (stopped) return;
      if (result?.proc && ready(result.proc)) return;
      if (result?.abort) onExhausted({ lastExitCode });
      else schedule();
    }, delay);
    timer.unref?.();
  }

  function watch(proc) {
    if (stopped || current) throw new Error("Cannot replace an owned server child");
    current = proc;
    proc.once("exit", (code) => {
      // Late exits from a failed boot must not clear a replacement's state.
      if (current !== proc) return;
      // Why a server that served went down; how a restart then failed is not that.
      if (readySince !== null) {
        lastExitCode = code ?? null;
        pauseMs = code === ERROR_RESTART_EXIT_CODE ? pauses.next(now() - readySince) : 0;
      }
      const wasReady = readySince !== null;
      if (wasReady && now() - readySince >= stableUptimeMs) attempts = 0;
      current = null;
      readySince = null;
      onUnavailable();
      if (wasReady) schedule();
    });
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    stopped = true;
    clearTimeout(timer);
    timer = null;
    const proc = current;
    current = null;
    readySince = null;
    onUnavailable();
    shutdownPromise = Promise.resolve(stop(proc));
    return shutdownPromise;
  }

  return { watch, ready, isCurrent, shutdown };
}
