import { describe, expect, it } from "vitest";

import { hardStop } from "./hard-stops.ts";
import { SCRIPT_NOTE } from "./script-note.ts";

describe("what bots are told about scripts", () => {
  const stops = (command: string) => hardStop({ tool: "Bash", summary: command, command })?.stop ?? null;

  it("sends them to a way that is let through, and away from the ones that wait", () => {
    expect(SCRIPT_NOTE).toContain("write it to a new file and run that file in the same step");
    for (const command of ["node probe.mjs", "python probe.py", "bash probe.sh"]) expect([command, stops(command)]).toEqual([command, null]);
    expect(SCRIPT_NOTE).toContain("a heredoc, or code after -c or -e");
    for (const command of ["node <<'E'\nx()\nE", "python -c 'x()'", "node -e 'x()'"]) expect([command, stops(command)]).toEqual([command, "unclear"]);
  });

  it("does not ask them to delete the file, which would wait too", () => {
    expect(SCRIPT_NOTE).not.toMatch(/delete|remove/i);
    expect(stops("node probe.mjs; rm probe.mjs")).toBe("destructive");
  });
});
