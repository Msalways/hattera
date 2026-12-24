// What a confined command's result says about the sandbox, so that a refusal
// does not read as a fault of the project. The system tells a refused
// program only "not permitted", so this reads the command's own output for
// that, and for the few tools whose failure looks like something else.
import type { LeftBehind } from "./sandbox.ts";

/** Lines of refusals a result names. */
const NAMED = 3;
const LINE = 240;

/** What the system answers a refused call with: macOS, then Linux. */
const REFUSED = /operation not permitted|\bEPERM\b|read-only file system|\bEROFS\b/i;

/** Failures the sandbox causes without either word. */
const KNOWN: readonly { says: RegExp; means: string }[] = [
  { says: /uv_os_get_passwd|getpwuid|no user exists for uid|cannot find name for user ID/i, means: "looking up the owner's user name: there is no user directory in the sandbox" },
  { says: /\bEMFILE\b.*watch|watch.*\bEMFILE\b/i, means: "watching a folder for changes (a single file can be watched)" },
  { says: /sandbox_apply|sandbox initialization failed|no usable sandbox|setuid sandbox/i, means: "a sandbox inside the sandbox, as browsers and some build tools start one; run the browser with its own sandbox off" },
];

/** What the sandbox refused, as far as the output shows it. */
export function refusals(output: string): string[] {
  const found = KNOWN.filter(({ says }) => output.split("\n").some((line) => says.test(line))).map(({ means }) => means);
  for (const line of output.split("\n")) {
    if (found.length >= NAMED) break;
    const told = line.trim().slice(0, LINE);
    if (REFUSED.test(line) && !KNOWN.some(({ says }) => says.test(line)) && !found.includes(told)) found.push(told);
  }
  return found.slice(0, NAMED);
}

/** The lines added to a confined command's output, and whether what it left
 * behind makes it a failure whatever it exited with. */
export function sandboxNotes(output: string, exitedClean: boolean, left: LeftBehind): { lines: string[]; spoiled: boolean } {
  const lines = [
    ...(exitedClean ? [] : refusals(output).map((what) => `the sandbox refused: ${what}`)),
    ...(left.programs.length ? [`the command ended and left programs running that could still change the work copy: ${left.programs.slice(0, 5).join(", ")}${left.programs.length > 5 ? `, and ${left.programs.length - 5} more` : ""}. Hattera ended them and counts the command as failed; it has to stop what it starts`] : []),
    ...(left.unsettled ? ["they start anew faster than they can be ended, so this work copy may still change: Hattera runs nothing more in it until they are gone"] : []),
    ...(left.planted.length ? [`the command made or changed ${left.planted.slice(0, 5).join(", ")}${left.planted.length > 5 ? `, and ${left.planted.length - 5} more` : ""} in the work copy, which configures git, an engine or a shell. Hattera took that out and counts the command as failed`] : []),
  ];
  return { lines, spoiled: left.programs.length > 0 || left.planted.length > 0 || left.unsettled === true };
}
