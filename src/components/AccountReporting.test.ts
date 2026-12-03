// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { AccountMetric, AccountReporting } from "../../shared/account-usage";
import { AccountReportingView } from "./AccountReporting";

const NOW = Date.UTC(2026, 10, 25, 15, 0, 0);
const metric = (over: Partial<AccountMetric>): AccountMetric => ({
  id: "m", label: "Session", scope: null, unit: "percent", used: null, remaining: null, limit: null, windowSeconds: null, resetsAt: null, ...over,
});
function text(metrics: AccountMetric[]): string {
  const container = document.createElement("div");
  const reporting: AccountReporting = { status: "current", source: "Provider", collectedAt: null, message: null, dashboardUrl: null, metrics };
  const root = createRoot(container);
  flushSync(() => root.render(createElement(AccountReportingView, { reporting, now: NOW })));
  const out = container.textContent ?? "";
  flushSync(() => root.unmount());
  return out;
}

describe("AccountReportingView", () => {
  it("says usage is unavailable when the provider reported no value, and keeps the missing reset explicit", () => {
    const out = text([metric({})]);
    expect(out).toContain("Usage unavailable");
    expect(out).toContain("Reset time unavailable");
  });
  it("shows a real reset time and no unavailable text when one is reported", () => {
    const out = text([metric({ used: 40, resetsAt: new Date(NOW + 3_600_000).toISOString() })]);
    expect(out).toContain("40%");
    expect(out).not.toContain("Reset time unavailable");
  });
});
