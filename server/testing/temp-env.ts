// Point this process's os.tmpdir() at a test-owned folder.
//
// os.tmpdir() reads TMPDIR on macOS and Linux but TEMP, then TMP, on Windows,
// so a test that sets TMPDIR alone keeps writing into the runner's real temp
// folder on Windows. Set all three; the returned function restores each one.
const KEYS = ["TMPDIR", "TEMP", "TMP"] as const;

export function useTempDir(dir: string): () => void {
  const saved = KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of KEYS) process.env[key] = dir;
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
