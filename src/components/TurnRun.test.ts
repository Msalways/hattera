import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TurnRun } from "./TurnRun";
import { TURN_PILL } from "./changes/TurnChanges";
import { t } from "@/lib/i18n";
import { showRun, type RunStep } from "@/lib/verify-steps";

const steps: RunStep[] = [
  { id: "s1", label: "doctor", command: "pnpm control:hattera doctor --url http://127.0.0.1:8799", status: "passed", dryRun: false, verified: true },
  { id: "s2", label: "send", command: "node --experimental-strip-types scripts/control-hattera.ts send --bot x --text y", status: "failed", dryRun: false, verified: true },
  { id: "s3", label: "git push", command: "git push origin main", status: "running", dryRun: false, verified: false },
];
const passing: RunStep[] = [
  { id: "p1", label: "npm test", command: "npm test", status: "passed", dryRun: false, verified: false },
  { id: "p2", label: "npm run build", command: "npm run build", status: "passed", dryRun: false, verified: false },
];
const ROW = `aria-label="${t("chat.verify.row")}"`;
const TAG = `>${t("chat.verify.verifiedTag")}<`;
const noop = () => undefined;
const render = (props: Partial<Parameters<typeof TurnRun>[0]> = {}) =>
  renderToStaticMarkup(createElement(TurnRun, { steps, canSave: true, skill: null, onSave: noop, ...props }));

describe("TurnRun", () => {
  it("renders nothing without steps", () => {
    expect(render({ steps: [] })).toBe("");
  });

  it("is a footer row of its turn: no floating card, no shadow, no dismiss", () => {
    const markup = render();
    expect(markup).toMatch(new RegExp(`^<section ${ROW} data-turn-run="true" class="w-full max-w-\\[840px\\] text-\\[13px\\]">`));
    expect(markup).toContain(`>${t("chat.verify.row")}<`);
    expect(markup).not.toContain("shadow");
    expect(markup).not.toContain("pointer-events-auto");
    expect(markup).not.toContain("absolute");
    // its buttons are the same pills as the Changes in this turn row beside it
    expect(markup).toContain(`data-turn-run-toggle="true" class="${TURN_PILL}"`);
    expect(markup).toContain(`data-turn-run-save="true" class="${TURN_PILL}"`);
  });

  it("announces the run's summary, failed count included, in the danger tone", () => {
    const markup = render();
    expect(markup).toMatch(/<span role="status" aria-live="polite" aria-atomic="true" class="[^"]*text-danger">3 steps · 2 verified · 1 failed · 1 running</);
    expect(render({ steps: passing })).toMatch(/<span role="status" aria-live="polite" aria-atomic="true" class="[^"]*text-ink-tertiary">2 steps</);
  });

  it("opens on a failed step: each command with its pass or fail mark, verified ones tagged", () => {
    const markup = render();
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain(`>${t("chat.verify.hideSteps")}<`);
    expect(markup).toMatch(/<ol tabindex="0" aria-label="[^"]+"/);
    expect(markup).toContain(">doctor<");
    expect(markup).toContain(">send<");
    expect(markup).toContain(">git push<");
    expect(markup).toContain('title="pnpm control:hattera doctor --url http://127.0.0.1:8799"');
    expect(markup).toContain('title="git push origin main"');
    expect(markup).toContain("text-success");
    expect(markup).toContain("text-danger");
    expect(markup).toContain("animate-spin");
    // the tag sits between the label and the command, on verified steps only
    expect(markup.match(new RegExp(TAG, "g"))).toHaveLength(2);
    expect(markup).toMatch(new RegExp(`>doctor</span><span class="[^"]*text-success">${t("chat.verify.verifiedTag")}</span><code`));
    expect(markup).toMatch(/>git push<\/span><code/);
  });

  it("stays one line for a clean run, with Show steps and Save on the row", () => {
    const markup = render({ steps: passing });
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain(`>${t("chat.verify.showSteps")}<`);
    expect(markup).not.toContain("<ol");
    expect(markup).toContain(t("chat.verify.save"));
    // the hint rides on Save as its tooltip while the steps are folded
    expect(markup).toContain(`title="${t("chat.verify.saveHint")}"`);
  });

  it("starts folded for a long run even with a failure", () => {
    const long = Array.from({ length: 7 }, (_, i) => ({ ...steps[1], id: `s${i}`, label: `step${i}` }));
    const markup = render({ steps: long });
    expect(markup).toContain("7 steps · 7 verified · 7 failed");
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain("<ol");
  });

  it("explains under the open steps that Save fills the message instead of sending", () => {
    expect(render()).toMatch(new RegExp(`</ol><p class="[^"]*">${t("chat.verify.saveHint")}</p>`));
  });

  it("offers no Save and no hint when the run cannot be saved", () => {
    const markup = render({ canSave: false });
    expect(markup).toContain(">doctor<");
    expect(markup).not.toContain(t("chat.verify.save"));
    expect(markup).not.toContain(t("chat.verify.saveHint"));
    expect(markup).not.toContain(t("chat.verify.staged"));
  });

  it("says the skill is staged instead of offering Save again", () => {
    const markup = render({ skill: "pending" });
    expect(markup).toContain(t("chat.verify.staged"));
    expect(markup).not.toContain(t("chat.verify.save"));
    expect(markup).not.toContain(t("chat.verify.saveHint"));
  });

  it("says the skill is saved once it applied, with no review promised", () => {
    const markup = render({ skill: "saved" });
    expect(markup).toContain(t("chat.verify.saved"));
    expect(markup).not.toContain(t("chat.verify.staged"));
    expect(markup).not.toContain(t("chat.verify.saveHint"));
  });

  it("renders whatever steps it is given; whether one unverified command is worth a row is the caller's call", () => {
    const one = [steps[2]];
    const markup = render({ steps: one });
    expect(markup).toContain(ROW);
    expect(markup).toContain("1 step · 1 running");
    expect(markup).not.toContain(TAG);
    // ChatView asks this before mounting the row
    expect(showRun(one)).toBe(false);
    expect(showRun(steps)).toBe(true);
  });
});
