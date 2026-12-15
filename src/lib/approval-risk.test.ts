import { describe, expect, it } from "vitest";
import { isDestructiveApproval } from "./approval-risk";

describe("isDestructiveApproval", () => {
  it("flags deleting and force-pushing commands", () => {
    expect(isDestructiveApproval("Bash", "rm -rf build")).toBe(true);
    expect(isDestructiveApproval("Bash", "npm run build && git push --force")).toBe(true);
    expect(isDestructiveApproval("shell", "git reset --hard HEAD~1")).toBe(true);
    expect(isDestructiveApproval("Bash", "psql -c 'DROP TABLE users'")).toBe(true);
    expect(isDestructiveApproval("delete", "src/old.ts")).toBe(true);
  });
  it("leaves harmless commands and other tools alone", () => {
    expect(isDestructiveApproval("Bash", "ls -la")).toBe(false);
    expect(isDestructiveApproval("Bash", "pnpm test")).toBe(false);
    expect(isDestructiveApproval("Bash", "git push origin main")).toBe(false);
    expect(isDestructiveApproval("Write", "rm -rf build")).toBe(false);
    expect(isDestructiveApproval("Bash", undefined)).toBe(false);
  });
});
