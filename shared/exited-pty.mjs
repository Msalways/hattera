// What keeps running after a Windows shell exits by itself under node-pty
// 1.1.0: the worker thread that reads the shell's output. It ends that thread only in
// kill(), and kill() must not be called on a shell that is gone: it looks the
// shell up by process id and ends what it finds, and Windows gives the id of
// an ended process to another one.
//
// So this ends the reader alone, through node-pty's own dispose(), and signals
// no process. The pseudoconsole's handle and input pipe stay open until this
// process ends: node-pty has dropped its record of them by then, so even
// kill() would not close them. It reaches into the module, whose version package.json pins; the
// pty smoke (scripts/smoke-pty.mjs) fails on Windows if a new version moves it.

/** End the reader thread of a shell that has exited. False when this pty has
 * none (macOS and Linux). */
export function releaseExitedPty(pty) {
  const reader = pty?._agent?._conoutSocketWorker;
  if (typeof reader?.dispose !== "function") return false;
  reader.dispose();
  return true;
}
